// Mirrors core/ts/src/protocol.ts.
package dev.bb.voice.core

import org.json.JSONArray
import org.json.JSONObject

object Protocol {
    const val CORE_VERSION = "1.0.0"
    const val MAJOR = 1
    const val MINOR = 0
    @JvmField val KNOWN_FEATURES = setOf("callId", "resume.rotate", "resume.subject", "profile", "peer", "errorCodes", "endReasons", "transfer")

    const val RETRY_BASE_MS = 120L
    const val RETRY_MAX_MS = 1600L
    const val RESUME_DEADLINE_MS = 7500L
    const val MIC_BACKLOG_MS = 2000L
    /** From start to READY with audio ready; past it the call fails as a retryable server error. */
    const val CONNECT_DEADLINE_MS = 20000L
    /** earlyMic: newest speech kept before READY. */
    const val EARLY_MIC_MS = 20000L
    /** Rate the client opens audio at before READY says otherwise. */
    const val CONTRACT_HZ = 24000

    const val CLOSE_ACCESS_DENIED = 4401
    const val CLOSE_FORBIDDEN = 4403
    const val CLOSE_RESUME_REJECTED = 4410
    const val CLOSE_UNSUPPORTED = 4426

    fun retryDelay(attempt: Int): Long = minOf(RETRY_MAX_MS, RETRY_BASE_MS * (1L shl minOf(attempt, 8)))

    fun peerFromStatus(status: String): PeerState = when (status) {
        "active", "starting" -> PeerState.WORKING
        "waiting for you" -> PeerState.WAITING_APPROVAL
        else -> PeerState.IDLE
    }
}

data class Profile(val profileId: String, val revision: Int, val name: String) {
    companion object {
        @JvmStatic
        fun parse(value: Any?): Profile? {
            if (value !is JSONObject) return null
            val id = value.opt("profileId") as? String ?: return null
            val name = value.opt("name") as? String ?: return null
            val revision = value.opt("revision")
            if (revision !is Number || revision.toDouble() != Math.floor(revision.toDouble())) return null
            return Profile(id, revision.toInt(), name)
        }
    }
}

sealed class Negotiated {
    data class V1(val major: Int, val minor: Int, val serverVersion: String, val profile: Profile?) : Negotiated()
    object Legacy : Negotiated()
    data class Failed(val code: ErrorCode, val retryable: Boolean) : Negotiated()
}

object Negotiation {
    /** Section 2 of the contract: one capabilities answer → one outcome. */
    @JvmStatic
    fun negotiate(result: HttpResult?, allowLegacy: Boolean): Negotiated {
        if (result == null) return Negotiated.Failed(ErrorCode.NETWORK, true)
        if (result.status == 404) return if (allowLegacy) Negotiated.Legacy else Negotiated.Failed(ErrorCode.UNSUPPORTED_PROTOCOL, false)
        if (result.status == 401 || result.status == 403) return Negotiated.Failed(ErrorCode.ACCESS_DENIED, false)
        val body = result.body as? JSONObject
        val protocols = body?.opt("protocols") as? JSONArray
        if (result.status != 200 || body == null || body.opt("service") != "bb-voice-mode" || protocols == null) {
            return Negotiated.Failed(ErrorCode.SERVER, true)
        }
        var bestMinor = -1
        for (i in 0 until protocols.length()) {
            val entry = protocols.opt(i) as? JSONObject ?: continue
            val major = entry.opt("major") as? Number ?: continue
            val minor = entry.opt("minor") as? Number ?: continue
            if (major.toInt() != Protocol.MAJOR) continue
            bestMinor = maxOf(bestMinor, minOf(minor.toInt(), Protocol.MINOR))
        }
        val required = body.opt("required") as? JSONArray ?: JSONArray()
        var unknownRequired = false
        for (i in 0 until required.length()) {
            val feature = required.opt(i)
            if (feature !is String || feature !in Protocol.KNOWN_FEATURES) unknownRequired = true
        }
        if (bestMinor < 0 || unknownRequired) return Negotiated.Failed(ErrorCode.UNSUPPORTED_PROTOCOL, false)
        val target = body.opt("target") as? JSONObject
        val status = target?.opt("status")
        // The caller is signed in; this target is not available to them. Not a pairing problem.
        if (target != null && status != null && status != "ok") return Negotiated.Failed(ErrorCode.TARGET_UNAVAILABLE, false)
        return Negotiated.V1(Protocol.MAJOR, bestMinor, body.opt("serverVersion") as? String ?: "", Profile.parse(target?.opt("profile")))
    }
}
