pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "bb-voice-core"
include(":voice-core")
// The Android module needs ANDROID_HOME; JVM-only checkouts can build voice-core alone.
if (System.getenv("ANDROID_HOME") != null || file("local.properties").exists()) include(":voice-core-android")
