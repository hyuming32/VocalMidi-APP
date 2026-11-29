# VocalMIDI 網頁版（手機實測）

https://hyuming32.github.io/vocalmidi-app/

在手機或電腦的瀏覽器裡把歌曲分離成人聲／伴奏、分析旋律並匯出 MIDI。全部在本機處理，歌曲不會上傳；第一次使用下載約 60 MB，之後可離線使用（建議「加入主畫面」）。

這個 repo 只放建置好的網站檔案，由 GitHub Actions 自動發佈到 GitHub Pages。

- 分離模型：UVR-MDX-NET-Voc_FT（UVR 團隊，MIT 授權，見 `models/LICENSE.txt`）
- 推論引擎：onnxruntime-web（MIT 授權）

發佈方式：Settings → Pages → Deploy from a branch（main / root）。
