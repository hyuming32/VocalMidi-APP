plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.vocalmidi.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.vocalmidi.app"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    // 確保大型模型、WASM、ES 模組與鋼琴取樣檔不被壓縮損壞
    androidResources {
        noCompress += listOf("onnx", "wasm", "mjs", "mp3")
    }
}

// 建置前從專案根目錄同步網頁資源到 assets/www，避免手動維護兩份
val webRootDir = rootProject.projectDir.parentFile
val webAssetsDir = layout.projectDirectory.dir("src/main/assets/www")

val syncWebAssets by tasks.registering(Sync::class) {
    from(webRootDir) {
        include(
            "index.html",
            "sing.html",
            "sing-app.js",
            "sing.css",
            "version.js",
            "worker.js",
            "app.js",
            "song.html",
            "style.css",
            "manifest.webmanifest",
            "sw.js",
            "src/**",
            "vendor/**",
            "models/**",
            "samples/**",
            "icons/**"
        )
        exclude(
            ".git/**",
            "android/**",
            "GEMINI_*",
            "_manual_tmp/**",
            "blog-assets/**",
            "*.pdf",
            "scripts/**",
            "CNAME",
            "README*"
        )
    }
    into(webAssetsDir)
}

tasks.named("preBuild").configure {
    dependsOn(syncWebAssets)
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.12.1")
}
