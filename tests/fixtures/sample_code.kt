package com.example.demo.sample

class SampleNetworkClient {

    // TODO: mover timeout a RemoteConfig
    val timeoutSeconds: Int = 30

    fun defaultErrorMessage(): String {
        return "Error de conexión"
    }

    fun isValidTimeout(value: Int): Boolean {
        return value in 5..120
    }

    fun buildEndpoint(baseUrl: String, path: String): String {
        val cleanBase = baseUrl.trimEnd('/')
        val cleanPath = path.trimStart('/')
        return "$cleanBase/$cleanPath"
    }
}
