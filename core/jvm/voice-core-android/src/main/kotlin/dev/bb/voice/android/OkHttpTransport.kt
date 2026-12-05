// OkHttp implementations of the core's Http and SocketFactory ports.
// Network I/O runs on OkHttp's threads; results are posted to the core thread.
// Credentials come from a BbCredentials provider; they never reach logs or events.
package dev.bb.voice.android

import dev.bb.voice.core.CoreSocket
import dev.bb.voice.core.CoreSocketListener
import dev.bb.voice.core.Http
import dev.bb.voice.core.HttpCallback
import dev.bb.voice.core.HttpResult
import dev.bb.voice.core.SocketFactory
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Supplies BB request headers (Cookie, Origin, Authorization). May block; never called on the core thread. */
fun interface BbCredentials {
    /** Throws BbAccessRevoked when the device lost its access. */
    @Throws(IOException::class)
    fun headers(refresh: Boolean): Map<String, String>
}

class BbAccessRevoked : IOException("BB access revoked")

class OkHttpTransport @JvmOverloads constructor(
    private val thread: CoreThread,
    private val credentials: BbCredentials,
    private val client: OkHttpClient = defaultClient(),
) : Http, SocketFactory {
    companion object {
        /**
         * Some networks reach BB in ~12 s per request (a slow CDN path), so every step gets 45 s;
         * pings 25 s apart so a slow pong is not taken for a dead socket. The core's connect deadline
         * bounds the whole start.
         */
        @JvmStatic fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .connectTimeout(45, TimeUnit.SECONDS).readTimeout(45, TimeUnit.SECONDS).writeTimeout(45, TimeUnit.SECONDS)
            .pingInterval(25, TimeUnit.SECONDS).build()
    }

    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "bb-voice-credentials") }
    /** Headers of the last session open, reused for resume so the BB subject stays the same. */
    @Volatile private var sessionHeaders: Map<String, String>? = null

    override fun getJson(url: String, callback: HttpCallback) {
        io.execute {
            val headers = try {
                credentials.headers(false)
            } catch (_: BbAccessRevoked) {
                thread.execute { callback.done(HttpResult(401, null)) }
                return@execute
            } catch (_: Exception) {
                thread.execute { callback.done(null) }
                return@execute
            }
            val request = Request.Builder().url(url).apply { headers.forEach { (k, v) -> header(k, v) } }.get().build()
            client.newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = thread.execute { callback.done(null) }
                override fun onResponse(call: Call, response: Response) {
                    val result = response.use {
                        val text = it.body?.string().orEmpty()
                        val body = if (it.code == 200) try { JSONObject(text) } catch (_: Exception) { null } else null
                        HttpResult(it.code, body)
                    }
                    thread.execute { callback.done(result) }
                }
            })
        }
    }

    override fun open(url: String, listener: CoreSocketListener): CoreSocket {
        val socket = Socket(listener)
        val resume = url.contains("transport=resume")
        io.execute {
            val headers = try {
                if (resume) sessionHeaders ?: credentials.headers(false) else credentials.headers(false).also { sessionHeaders = it }
            } catch (e: BbAccessRevoked) {
                return@execute thread.execute { socket.deliverClose(4401, "access revoked") }
            } catch (e: Exception) {
                return@execute thread.execute { socket.deliverClose(1006, "credentials unavailable") }
            }
            val request = Request.Builder().url(url).apply { headers.forEach { (k, v) -> header(k, v) } }.build()
            socket.attach(client.newWebSocket(request, socket.okListener))
        }
        return socket
    }

    fun shutdown() {
        io.shutdown()
    }

    private inner class Socket(private val listener: CoreSocketListener) : CoreSocket {
        @Volatile private var ws: WebSocket? = null
        @Volatile private var closedByCore = false
        private var finished = false

        fun attach(socket: WebSocket) {
            ws = socket
            if (closedByCore) socket.close(1000, "Ended")
        }

        /** Runs on the core thread. Delivers at most one close. */
        fun deliverClose(code: Int, reason: String) {
            if (finished) return
            finished = true
            if (!closedByCore) listener.closed(code, reason)
        }

        val okListener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = thread.execute { if (!finished) listener.open() }
            override fun onMessage(webSocket: WebSocket, text: String) = thread.execute { if (!finished) listener.message(text) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                thread.execute { deliverClose(code, reason) }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = thread.execute { deliverClose(code, reason) }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                // A refused upgrade carries the HTTP status: map BB auth failures to the v1 close codes.
                val code = when (response?.code) { 401, 403 -> 4401; 404 -> 4426; else -> 1006 }
                thread.execute { deliverClose(code, "failure") }
            }
        }

        override fun send(text: String): Boolean {
            val socket = ws ?: return false
            return !finished && socket.send(text)
        }

        override fun close(code: Int, reason: String) {
            closedByCore = true
            finished = true
            ws?.close(if (code in 1000..4999 && code != 1004 && code != 1005 && code != 1006) code else 1000, reason)
        }
    }
}
