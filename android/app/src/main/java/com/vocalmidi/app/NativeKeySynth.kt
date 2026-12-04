package com.vocalmidi.app

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.Process
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.tanh

/**
 * 原生低延遲鋼琴觸鍵合成器：
 * - 優先使用 Salamander Grand Piano V3 真鋼琴 MP3 取樣（背景以 MediaExtractor + MediaCodec 解碼）
 * - 取樣尚未解碼完成前，自動以加法合成音色（renderAdditiveNote）無阻塞 fallback
 * - 透過 AudioTrack (PERFORMANCE_MODE_LOW_LATENCY + ENCODING_PCM_FLOAT) 與高優先權混音執行緒即時輸出
 */
class NativeKeySynth(context: Context) {

    private data class SampleSpec(val name: String, val rootMidi: Int)
    private data class SampleData(val pcm: FloatArray, val sampleRate: Int)

    private data class Voice(
        val midi: Int,
        var pcm: FloatArray?,
        val isSample: Boolean,
        val step: Double = 1.0,
        var pos: Int = 0,
        var posD: Double = 0.0,
        var releasing: Boolean = false,
        var fastFading: Boolean = false,
        var envGain: Float = 1.0f,
        var cancelledBeforeReady: Boolean = false
    )

    private val assetManager = context.applicationContext.assets
    private val sampleRate: Int
    private val framesPerBuffer: Int
    private val audioTrack: AudioTrack

    // 取樣快取與解碼佇列（key = rootMidi）
    private val sampleCache = ConcurrentHashMap<Int, SampleData>()
    private val queuedSamples = ConcurrentHashMap.newKeySet<Int>()
    private val sampleQueue = LinkedBlockingDeque<Int>()

    // 加法合成 fallback 快取與渲染佇列（key = midi）
    private val pcmCache = ConcurrentHashMap<Int, FloatArray>()
    private val queuedRenders = ConcurrentHashMap.newKeySet<Int>()
    private val renderQueue = LinkedBlockingDeque<Int>()

    private val lock = ReentrantLock()
    private val wakeCondition = lock.newCondition()
    private val voices = ArrayList<Voice>(MAX_POLYPHONY)

    @Volatile
    private var prepared = false

    @Volatile
    private var paused = false

    @Volatile
    private var released = false

    private val releaseCoeff: Float
    private val fastFadeCoeff: Float

    private var sampleDecodeThread: Thread? = null
    private var renderThread: Thread? = null
    private val mixThread: Thread

    init {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val rateProp = am?.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE)?.toIntOrNull()
        val framesProp = am?.getProperty(AudioManager.PROPERTY_OUTPUT_FRAMES_PER_BUFFER)?.toIntOrNull()

        sampleRate = if (rateProp != null && rateProp in 8000..192000) rateProp else DEFAULT_SAMPLE_RATE
        framesPerBuffer = if (framesProp != null && framesProp in 32..4096) framesProp else DEFAULT_FRAMES_PER_BUFFER

        releaseCoeff = exp(-ln(10000.0) / (RELEASE_SEC * sampleRate)).toFloat()
        fastFadeCoeff = exp(-ln(10000.0) / (FAST_FADE_SEC * sampleRate)).toFloat()

        val minBufBytes = AudioTrack.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_OUT_MONO,
            AudioFormat.ENCODING_PCM_FLOAT
        ).coerceAtLeast(framesPerBuffer * 4)
        val bufferSizeBytes = max(minBufBytes, framesPerBuffer * 2 * 4)

        val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()

        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
            .setSampleRate(sampleRate)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()

        audioTrack = AudioTrack.Builder()
            .setAudioAttributes(attributes)
            .setAudioFormat(format)
            .setBufferSizeInBytes(bufferSizeBytes)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
            .build()

        mixThread = Thread({ runMixLoop() }, "VocalMidi-AudioMix").apply {
            isDaemon = true
            start()
        }
    }

    /** 啟動背景取樣解碼與加法合成 fallback 預渲染（優先中央音域） */
    fun prepare() {
        if (released || prepared) return
        synchronized(this) {
            if (released || prepared) return
            prepared = true

            // 1. 依距離中央 C (60) 由近到遠排入 30 個取樣解碼任務
            for (spec in ORDERED_SAMPLES) {
                enqueueSampleDecode(spec.rootMidi, urgent = false)
            }
            sampleDecodeThread = Thread({ runSampleDecodeLoop() }, "VocalMidi-SampleDecode").apply {
                isDaemon = true
                start()
            }

            // 2. 預渲染常用音域 36..84 作為取樣載入前的即時 fallback
            for (m in 36..84) {
                enqueueRender(m, urgent = false)
            }
            renderThread = Thread({ runRenderLoop() }, "VocalMidi-SynthRender").apply {
                isDaemon = true
                start()
            }
        }
    }

    /** 觸發琴鍵發聲（非阻塞，可安全從 WebView JS 橋接執行緒呼叫） */
    fun noteOn(midi: Int) {
        if (released || midi < MIN_MIDI || midi > MAX_MIDI) return
        if (!prepared) prepare()

        val nearest = findNearestSample(midi)
        val sample = sampleCache[nearest.rootMidi]
        val newVoice: Voice

        if (sample != null) {
            val pitchRatio = 2.0.pow((midi - nearest.rootMidi) / 12.0)
            val step = pitchRatio * (sample.sampleRate.toDouble() / sampleRate.toDouble())
            newVoice = Voice(
                midi = midi,
                pcm = sample.pcm,
                isSample = true,
                step = step
            )
        } else {
            // 取樣尚未解碼完成：將該取樣插隊至最前面，同時使用加法合成 fallback 發聲
            enqueueSampleDecode(nearest.rootMidi, urgent = true)
            val cachedAdditive = pcmCache[midi]
            if (cachedAdditive == null) {
                enqueueRender(midi, urgent = true)
            }
            newVoice = Voice(
                midi = midi,
                pcm = cachedAdditive,
                isSample = false,
                step = 1.0
            )
        }

        lock.withLock {
            if (released) return
            for (i in 0 until voices.size) {
                val v = voices[i]
                if (v.midi == midi && !v.fastFading) {
                    if (v.pcm == null) {
                        v.cancelledBeforeReady = true
                    } else {
                        v.fastFading = true
                    }
                }
            }
            voices.removeAll { it.cancelledBeforeReady }

            if (voices.size >= MAX_POLYPHONY) {
                val fadeIdx = voices.indexOfFirst { it.releasing || it.fastFading }
                voices.removeAt(if (fadeIdx >= 0) fadeIdx else 0)
            }

            voices.add(newVoice)
            wakeCondition.signalAll()
        }
    }

    /** 釋放琴鍵進入約 0.3 秒指數淡出 */
    fun noteOff(midi: Int) {
        if (released || midi < MIN_MIDI || midi > MAX_MIDI) return
        lock.withLock {
            var changed = false
            for (i in 0 until voices.size) {
                val v = voices[i]
                if (v.midi == midi && !v.releasing && !v.fastFading) {
                    v.releasing = true
                    changed = true
                }
            }
            if (changed) {
                wakeCondition.signalAll()
            }
        }
    }

    /** 立即停止所有發聲中的音符 */
    fun allNotesOff() {
        lock.withLock {
            if (voices.isEmpty()) return
            for (i in 0 until voices.size) {
                val v = voices[i]
                if (v.pcm == null) {
                    v.cancelledBeforeReady = true
                } else {
                    v.fastFading = true
                }
            }
            voices.removeAll { it.cancelledBeforeReady }
            wakeCondition.signalAll()
        }
    }

    fun onPause() {
        lock.withLock {
            paused = true
            voices.clear()
            wakeCondition.signalAll()
        }
        try {
            if (audioTrack.playState == AudioTrack.PLAYSTATE_PLAYING) {
                audioTrack.pause()
                audioTrack.flush()
            }
        } catch (_: IllegalStateException) {
        }
    }

    fun onResume() {
        lock.withLock {
            paused = false
            wakeCondition.signalAll()
        }
    }

    fun release() {
        lock.withLock {
            if (released) return
            released = true
            voices.clear()
            wakeCondition.signalAll()
        }
        sampleDecodeThread?.interrupt()
        renderThread?.interrupt()
        try {
            mixThread.join(300)
        } catch (_: InterruptedException) {
        }
        try {
            audioTrack.pause()
            audioTrack.flush()
            audioTrack.release()
        } catch (_: IllegalStateException) {
        }
        sampleCache.clear()
        sampleQueue.clear()
        queuedSamples.clear()
        pcmCache.clear()
        renderQueue.clear()
        queuedRenders.clear()
    }

    private fun enqueueSampleDecode(rootMidi: Int, urgent: Boolean) {
        if (sampleCache.containsKey(rootMidi)) return
        if (urgent) {
            sampleQueue.remove(rootMidi)
            sampleQueue.offerFirst(rootMidi)
            queuedSamples.add(rootMidi)
        } else if (queuedSamples.add(rootMidi)) {
            sampleQueue.offerLast(rootMidi)
        }
    }

    private fun enqueueRender(midi: Int, urgent: Boolean) {
        if (pcmCache.containsKey(midi)) return
        if (urgent) {
            renderQueue.remove(midi)
            renderQueue.offerFirst(midi)
            queuedRenders.add(midi)
        } else if (queuedRenders.add(midi)) {
            renderQueue.offerLast(midi)
        }
    }

    private fun runSampleDecodeLoop() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
        while (!released && !Thread.currentThread().isInterrupted) {
            val rootMidi = try {
                sampleQueue.takeFirst()
            } catch (_: InterruptedException) {
                break
            }
            queuedSamples.remove(rootMidi)
            if (sampleCache.containsKey(rootMidi)) continue

            val spec = SAMPLE_BY_MIDI[rootMidi] ?: continue
            val decoded = decodeMp3Asset("www/samples/piano/${spec.name}.mp3")
            if (decoded != null) {
                sampleCache[rootMidi] = decoded
            }
        }
    }

    private fun decodeMp3Asset(assetPath: String): SampleData? {
        val extractor = MediaExtractor()
        var codec: MediaCodec? = null
        return try {
            assetManager.openFd(assetPath).use { afd ->
                extractor.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
            }
            var trackIdx = -1
            var format: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val f = extractor.getTrackFormat(i)
                val mime = f.getString(MediaFormat.KEY_MIME)
                if (mime != null && mime.startsWith("audio/")) {
                    trackIdx = i
                    format = f
                    break
                }
            }
            if (trackIdx < 0 || format == null) return null

            extractor.selectTrack(trackIdx)
            val mime = format.getString(MediaFormat.KEY_MIME) ?: return null
            var srcRate = if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            } else {
                sampleRate
            }
            var channels = if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                format.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceAtLeast(1)
            } else {
                1
            }
            var pcmEncoding = AudioFormat.ENCODING_PCM_16BIT

            codec = MediaCodec.createDecoderByType(mime).apply {
                configure(format, null, null, 0)
                start()
            }

            val info = MediaCodec.BufferInfo()
            var outBuf = FloatArray(max(srcRate * 8, 65536))
            var outLen = 0
            var inputDone = false
            var outputDone = false

            while (!outputDone && !released && !Thread.currentThread().isInterrupted) {
                if (!inputDone) {
                    val inIdx = codec.dequeueInputBuffer(5000)
                    if (inIdx >= 0) {
                        val inBuffer = codec.getInputBuffer(inIdx)
                        if (inBuffer != null) {
                            val size = extractor.readSampleData(inBuffer, 0)
                            if (size < 0) {
                                codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                inputDone = true
                            } else {
                                codec.queueInputBuffer(inIdx, 0, size, extractor.sampleTime, 0)
                                extractor.advance()
                            }
                        }
                    }
                }

                val outIdx = codec.dequeueOutputBuffer(info, 5000)
                when {
                    outIdx >= 0 -> {
                        val chunk = codec.getOutputBuffer(outIdx)
                        if (chunk != null && info.size > 0) {
                            chunk.position(info.offset)
                            chunk.limit(info.offset + info.size)

                            if (pcmEncoding == AudioFormat.ENCODING_PCM_FLOAT) {
                                val fb = chunk.order(ByteOrder.nativeOrder()).asFloatBuffer()
                                val totalSamples = fb.remaining()
                                val frames = totalSamples / channels
                                if (outLen + frames > outBuf.size) {
                                    outBuf = outBuf.copyOf(max(outBuf.size * 2, outLen + frames))
                                }
                                if (channels == 1) {
                                    fb.get(outBuf, outLen, frames)
                                    outLen += frames
                                } else {
                                    val invCh = 1.0f / channels
                                    for (f in 0 until frames) {
                                        var sum = 0f
                                        for (c in 0 until channels) sum += fb.get()
                                        outBuf[outLen++] = sum * invCh
                                    }
                                }
                            } else {
                                val sb = chunk.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                                val totalSamples = sb.remaining()
                                val frames = totalSamples / channels
                                if (outLen + frames > outBuf.size) {
                                    outBuf = outBuf.copyOf(max(outBuf.size * 2, outLen + frames))
                                }
                                val scale = 1.0f / 32768.0f
                                if (channels == 1) {
                                    for (f in 0 until frames) {
                                        outBuf[outLen++] = sb.get() * scale
                                    }
                                } else {
                                    val invCh = scale / channels
                                    for (f in 0 until frames) {
                                        var sum = 0f
                                        for (c in 0 until channels) sum += sb.get().toFloat()
                                        outBuf[outLen++] = sum * invCh
                                    }
                                }
                            }
                        }
                        codec.releaseOutputBuffer(outIdx, false)
                        if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                            outputDone = true
                        }
                    }
                    outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        val outFmt = codec.outputFormat
                        if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                            srcRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        }
                        if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                            channels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceAtLeast(1)
                        }
                        if (outFmt.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                            pcmEncoding = outFmt.getInteger(MediaFormat.KEY_PCM_ENCODING)
                        }
                    }
                }
            }

            if (outLen <= 0 || released) null else SampleData(outBuf.copyOf(outLen), srcRate)
        } catch (_: Exception) {
            null
        } finally {
            try {
                codec?.stop()
            } catch (_: Exception) {
            }
            try {
                codec?.release()
            } catch (_: Exception) {
            }
            try {
                extractor.release()
            } catch (_: Exception) {
            }
        }
    }

    private fun runRenderLoop() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
        while (!released && !Thread.currentThread().isInterrupted) {
            val midi = try {
                renderQueue.takeFirst()
            } catch (_: InterruptedException) {
                break
            }
            queuedRenders.remove(midi)
            if (pcmCache.containsKey(midi)) continue

            val pcm = renderAdditiveNote(midi, sampleRate, NOTE_DURATION_SEC)
            pcmCache[midi] = pcm

            lock.withLock {
                var woke = false
                for (i in 0 until voices.size) {
                    val v = voices[i]
                    if (!v.isSample && v.midi == midi && v.pcm == null && !v.cancelledBeforeReady) {
                        v.pcm = pcm
                        woke = true
                    }
                }
                if (woke) {
                    wakeCondition.signalAll()
                }
            }
        }
    }

    private fun runMixLoop() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        val mixBuf = FloatArray(framesPerBuffer)
        val activeSnapshot = ArrayList<Voice>(MAX_POLYPHONY)
        var trackPlaying = false
        var idleSilentChunks = 0

        while (true) {
            var shouldPauseAndSleep = false

            lock.withLock {
                while (!released && (paused || (voices.isEmpty() && !trackPlaying))) {
                    wakeCondition.await()
                }
                if (released) return

                if (voices.isEmpty()) {
                    if (idleSilentChunks < IDLE_SILENT_CHUNKS) {
                        idleSilentChunks++
                        activeSnapshot.clear()
                    } else {
                        shouldPauseAndSleep = true
                    }
                } else {
                    idleSilentChunks = 0
                    activeSnapshot.clear()
                    activeSnapshot.addAll(voices)
                }
            }

            if (shouldPauseAndSleep) {
                if (trackPlaying) {
                    try {
                        audioTrack.pause()
                        audioTrack.flush()
                    } catch (_: IllegalStateException) {
                    }
                    trackPlaying = false
                }
                continue
            }

            if (!trackPlaying || audioTrack.playState != AudioTrack.PLAYSTATE_PLAYING) {
                try {
                    audioTrack.play()
                    trackPlaying = true
                } catch (_: IllegalStateException) {
                    continue
                }
            }

            mixBuf.fill(0f)

            for (i in 0 until activeSnapshot.size) {
                val v = activeSnapshot[i]
                val pcm = v.pcm ?: continue
                val totalLen = pcm.size
                var gain = v.envGain
                val isFast = v.fastFading
                val isRel = v.releasing
                val coeff = if (isFast) fastFadeCoeff else releaseCoeff

                if (v.isSample) {
                    var posD = v.posD
                    val step = v.step
                    for (s in 0 until framesPerBuffer) {
                        val idx = posD.toInt()
                        if (idx >= totalLen) {
                            posD = totalLen.toDouble()
                            break
                        }
                        val s0 = pcm[idx]
                        val s1 = if (idx + 1 < totalLen) pcm[idx + 1] else 0f
                        val frac = (posD - idx).toFloat()
                        val sampleVal = s0 + (s1 - s0) * frac

                        if (isFast || isRel) {
                            mixBuf[s] += sampleVal * gain
                            gain *= coeff
                            if (gain < MIN_GAIN) {
                                posD = totalLen.toDouble()
                                break
                            }
                        } else {
                            mixBuf[s] += sampleVal
                        }
                        posD += step
                    }
                    v.posD = posD
                    v.envGain = gain
                } else {
                    var pos = v.pos
                    val avail = (totalLen - pos).coerceAtMost(framesPerBuffer)
                    if (!isFast && !isRel) {
                        for (s in 0 until avail) {
                            mixBuf[s] += pcm[pos + s]
                        }
                        pos += avail
                    } else {
                        for (s in 0 until avail) {
                            mixBuf[s] += pcm[pos + s] * gain
                            gain *= coeff
                            if (gain < MIN_GAIN) {
                                pos = totalLen
                                break
                            }
                        }
                        if (gain >= MIN_GAIN) {
                            pos += avail
                        }
                    }
                    v.pos = pos
                    v.envGain = gain
                }
            }

            // 軟限幅防止多指和弦疊加爆音
            for (s in 0 until framesPerBuffer) {
                val x = mixBuf[s]
                if (x > SOFT_CLIP_THRESHOLD || x < -SOFT_CLIP_THRESHOLD) {
                    mixBuf[s] = tanh(x.toDouble()).toFloat()
                }
            }

            if (activeSnapshot.isNotEmpty()) {
                lock.withLock {
                    voices.removeAll { v ->
                        val pcm = v.pcm
                        v.cancelledBeforeReady ||
                            (pcm != null && (
                                v.envGain < MIN_GAIN ||
                                    (if (v.isSample) v.posD.toInt() >= pcm.size else v.pos >= pcm.size)
                                ))
                    }
                }
            }

            val written = audioTrack.write(mixBuf, 0, framesPerBuffer, AudioTrack.WRITE_BLOCKING)
            if (written < 0) {
                trackPlaying = false
            }
        }
    }

    companion object {
        private const val MIN_MIDI = 21
        private const val MAX_MIDI = 108
        private const val MAX_POLYPHONY = 32
        private const val DEFAULT_SAMPLE_RATE = 48000
        private const val DEFAULT_FRAMES_PER_BUFFER = 256
        private const val NOTE_DURATION_SEC = 3.2
        private const val RELEASE_SEC = 0.28
        private const val FAST_FADE_SEC = 0.008
        private const val MIN_GAIN = 0.0001f
        private const val SOFT_CLIP_THRESHOLD = 0.85f
        private const val IDLE_SILENT_CHUNKS = 2

        private val SAMPLE_LIST = listOf(
            SampleSpec("A0", 21),
            SampleSpec("C1", 24),
            SampleSpec("Ds1", 27),
            SampleSpec("Fs1", 30),
            SampleSpec("A1", 33),
            SampleSpec("C2", 36),
            SampleSpec("Ds2", 39),
            SampleSpec("Fs2", 42),
            SampleSpec("A2", 45),
            SampleSpec("C3", 48),
            SampleSpec("Ds3", 51),
            SampleSpec("Fs3", 54),
            SampleSpec("A3", 57),
            SampleSpec("C4", 60),
            SampleSpec("Ds4", 63),
            SampleSpec("Fs4", 66),
            SampleSpec("A4", 69),
            SampleSpec("C5", 72),
            SampleSpec("Ds5", 75),
            SampleSpec("Fs5", 78),
            SampleSpec("A5", 81),
            SampleSpec("C6", 84),
            SampleSpec("Ds6", 87),
            SampleSpec("Fs6", 90),
            SampleSpec("A6", 93),
            SampleSpec("C7", 96),
            SampleSpec("Ds7", 99),
            SampleSpec("Fs7", 102),
            SampleSpec("A7", 105),
            SampleSpec("C8", 108)
        )

        private val ORDERED_SAMPLES = SAMPLE_LIST.sortedWith(
            compareBy<SampleSpec>({ abs(it.rootMidi - 60) }, { it.rootMidi })
        )

        private val SAMPLE_BY_MIDI = SAMPLE_LIST.associateBy { it.rootMidi }

        private fun findNearestSample(midi: Int): SampleSpec {
            var best = SAMPLE_LIST[0]
            var bestDist = abs(midi - best.rootMidi)
            for (i in 1 until SAMPLE_LIST.size) {
                val spec = SAMPLE_LIST[i]
                val d = abs(midi - spec.rootMidi)
                if (d < bestDist) {
                    bestDist = d
                    best = spec
                }
            }
            return best
        }

        // 加法合成常數（與 src/ui/additivePiano.js 一致，作為取樣解碼前 fallback）
        private const val ATTACK = 0.008
        private const val DECAY = 0.22
        private const val SUSTAIN = 0.48
        private const val PIANO_DECAY = 3.5
        private const val PIANO_GAIN = 0.16
        private const val CHUNK_SIZE = 32
        private const val TABLE_SIZE = 16384
        private val HARMONICS = doubleArrayOf(1.0, 0.44, 0.23, 0.12, 0.07, 0.045, 0.025, 0.015)

        private val SIN_TABLE = DoubleArray(TABLE_SIZE + 1) { i ->
            sin((2.0 * PI * i) / TABLE_SIZE)
        }

        private fun computeEnvelope(t: Double): Double {
            val ads = if (t < ATTACK) {
                t / ATTACK
            } else {
                SUSTAIN + (1.0 - SUSTAIN) * exp(-max(t - ATTACK, 0.0) / DECAY)
            }
            return ads * exp(-t / PIANO_DECAY)
        }

        /** 忠實移植 renderAdditiveNote(midi, rate, durationSec) */
        fun renderAdditiveNote(midi: Int, rate: Int, durationSec: Double = NOTE_DURATION_SEC): FloatArray {
            val len = max(1, (durationSec * rate).roundToInt())
            val out = FloatArray(len)
            val hz = 440.0 * 2.0.pow((midi - 69) / 12.0)

            val nHarmMax = HARMONICS.size
            val phases = DoubleArray(nHarmMax)
            val phaseIncs = DoubleArray(nHarmMax)
            val nyquistLimit = rate * 0.48
            var activeHarmonics = 0
            for (h in 0 until nHarmMax) {
                val freq = hz * (h + 1)
                if (freq >= nyquistLimit) break
                phaseIncs[h] = freq / rate
                activeHarmonics = h + 1
            }

            val invRate = 1.0 / rate
            val chunkBuf = DoubleArray(CHUNK_SIZE)
            var pos = 0
            var age = 0

            while (pos < len) {
                val chunkLen = minOf(CHUNK_SIZE, len - pos)
                val invChunk = 1.0 / chunkLen
                val t0 = age * invRate
                val t1 = (age + chunkLen) * invRate

                val env0 = computeEnvelope(t0)
                val env1 = computeEnvelope(t1)
                val envStep = (env1 - env0) * invChunk

                chunkBuf.fill(0.0, 0, chunkLen)

                for (h in 0 until activeHarmonics) {
                    val strength = HARMONICS[h]
                    var amp: Double
                    val ampStep: Double
                    if (h == 0) {
                        amp = strength
                        ampStep = 0.0
                    } else {
                        val decayRate = h * 0.5
                        val d0 = strength * exp(-t0 * decayRate)
                        val d1 = strength * exp(-t1 * decayRate)
                        amp = d0
                        ampStep = (d1 - d0) * invChunk
                    }

                    var ph = phases[h]
                    val inc = phaseIncs[h]
                    for (s in 0 until chunkLen) {
                        val f = ph * TABLE_SIZE
                        val idx = f.toInt()
                        val frac = f - idx
                        val s0 = SIN_TABLE[idx]
                        val sinVal = s0 + (SIN_TABLE[idx + 1] - s0) * frac
                        chunkBuf[s] += amp * sinVal
                        amp += ampStep
                        ph += inc
                        if (ph >= 1.0) ph -= 1.0
                    }
                    phases[h] = ph
                }

                var env = env0
                for (s in 0 until chunkLen) {
                    out[pos + s] = (chunkBuf[s] * env * PIANO_GAIN).toFloat()
                    env += envStep
                }

                age += chunkLen
                pos += chunkLen
            }

            return out
        }
    }
}
