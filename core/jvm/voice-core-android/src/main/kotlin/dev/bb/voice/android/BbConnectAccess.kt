// BB Connect device access for Android shells, moved from bb-car-voice DeviceSession:
// redeem a one-time code for a machine credential, exchange it for a host session
// cookie, refresh the cookie before it expires, forget everything on revocation.
// Codes, credentials and cookies stay in EncryptedSharedPreferences: never in logs or events.
package dev.bb.voice.android

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import dev.bb.voice.core.AccessPort
import dev.bb.voice.core.AccessStatus
import dev.bb.voice.core.PairCallback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors

class BbConnectAccess @JvmOverloads constructor(
    context: Context,
    private val thread: CoreThread,
    /** https://<host> of the user's BB server. */
    private val serverUrl: String,
    private val deviceName: String,
    private val apexUrl: String = "https://getbb.app",
    private val client: OkHttpClient = OkHttpTransport.defaultClient(),
) : AccessPort, BbCredentials {
    private val host = serverUrl.removePrefix("https://").removeSuffix("/")
    private val apexHost = apexUrl.removePrefix("https://").removeSuffix("/")
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "bb-voice-access") }
    private val secrets: SharedPreferences by lazy {
        val app = context.applicationContext
        val key = MasterKey.Builder(app).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build()
        EncryptedSharedPreferences.create(app, "bb-device", key,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM)
    }
    @Volatile private var paired: Boolean? = null

    /** Reads the encrypted store once; call from a background thread before the first status(). */
    fun load() {
        paired = secrets.contains("device")
    }

    override fun status(): AccessStatus = if (paired ?: secrets.contains("device").also { paired = it }) AccessStatus.PAIRED else AccessStatus.UNPAIRED

    override fun pair(code: String, callback: PairCallback) {
        io.execute {
            val outcome = try {
                val body = JSONObject().put("code", code).put("deviceName", deviceName).put("kind", "mobile")
                val request = Request.Builder().url("$apexUrl/api/connect/redeem-machine")
                    .post(body.toString().toRequestBody("application/json".toMediaType())).build()
                val device = client.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) throw IOException("redeem HTTP ${response.code}")
                    JSONObject(response.body?.string().orEmpty())
                }
                if (device.getString("serverUrl").trimEnd('/') != serverUrl.trimEnd('/')) throw IOException("code from another server")
                if (!secrets.edit().putString("device", device.getString("credential")).remove("cookie").commit()) throw IOException("store")
                paired = true
                null
            } catch (e: Exception) {
                // Only the failure kind leaves this method, never the code or a response body.
                e.javaClass.simpleName
            }
            thread.execute { callback.done(outcome == null, outcome) }
        }
    }

    override fun unpair() {
        paired = false
        io.execute { secrets.edit().clear().commit() }
    }

    @Throws(IOException::class)
    override fun headers(refresh: Boolean): Map<String, String> {
        var cookie = secrets.getString("cookie", null)
        if (refresh || cookie == null || secrets.getLong("expires", 0) < System.currentTimeMillis() + 300_000) {
            val device = secrets.getString("device", null) ?: throw BbAccessRevoked()
            val request = Request.Builder().url("$serverUrl/api/connect/desktop-session")
                .header("x-bb-connect-machine", device)
                .post(ByteArray(0).toRequestBody(null)).build()
            // A slow network may time out once; desktop-session is safe to repeat (redeem never is).
            val opened = try {
                client.newCall(request).execute()
            } catch (e: java.io.InterruptedIOException) {
                client.newCall(request).execute()
            }
            opened.use { response ->
                if (response.code == 401 || response.code == 403) {
                    paired = false
                    secrets.edit().clear().commit()
                    throw BbAccessRevoked()
                }
                if (!response.isSuccessful) throw IOException("session HTTP ${response.code}")
                val c = JSONObject(response.body?.string().orEmpty()).getJSONObject("cookie")
                val domain = c.getString("domain").removePrefix(".")
                if (domain != host && domain != apexHost) throw IOException("session domain")
                cookie = c.getString("name") + "=" + c.getString("value")
                secrets.edit().putString("cookie", cookie).putLong("expires", c.getLong("expiresAt")).commit()
            }
        }
        return mapOf("Cookie" to cookie!!, "Origin" to serverUrl.trimEnd('/'))
    }
}
