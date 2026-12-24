import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Адрес сервера и ключ подписи лежат вне git: android/monzoid.properties
val local = Properties().apply {
    rootProject.file("monzoid.properties").takeIf { it.exists() }?.reader()?.use { load(it) }
}
// Для одной сборки адрес можно передать и так: -PserverUrl=http://10.0.2.2:3000
val serverUrl = (findProperty("serverUrl") as String? ?: local.getProperty("serverUrl"))?.trimEnd('/') ?: ""

android {
    namespace = "kz.monzoid.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "kz.monzoid.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0"
        buildConfigField("String", "SERVER_URL", "\"$serverUrl\"")
    }
    buildFeatures { buildConfig = true }

    signingConfigs {
        local.getProperty("keystore")?.let { path ->
            create("release") {
                storeFile = file(path)
                storePassword = local.getProperty("keystorePassword")
                keyAlias = "monzoid"
                keyPassword = local.getProperty("keystorePassword")
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.findByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { compilerOptions { jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17 } }

dependencies {
    implementation("androidx.activity:activity-ktx:1.11.0")
    implementation("androidx.webkit:webkit:1.14.0")
}
