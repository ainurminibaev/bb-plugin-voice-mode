// Shell profiles and call targets for protocol v1.
//
// Profiles live in the plugin's `profiles` setting, never in git. The server alone
// decides which thread a target reaches and which voice, language and address
// apply; who speaks comes from the target thread (identity.ts). Clients only
// show the profile name they get back. Logs carry profileId and revision only.
import { z } from "zod";

const Voices = z.object({ live: z.string().min(1).optional(), realtime: z.string().min(1).optional() }).strict();

const Profile = z.object({
  profileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/u),
  revision: z.number().int().min(1),
  name: z.string().min(1).max(80),
  language: z.string().min(2).max(8).optional(),
  voices: Voices.optional(),
  /** Threads that speak with this profile. */
  threads: z.array(z.string().regex(/^thr_[a-z0-9]+$/u)).default([]),
  /** Integration targets (e.g. a meeting bot) and the thread each one reaches. */
  integrations: z.array(z.object({
    targetId: z.string().regex(/^tgt_[a-z0-9_]+$/u),
    threadId: z.string().regex(/^thr_[a-z0-9]+$/u),
  }).strict()).default([]),
}).strict();

export type VoiceProfile = z.infer<typeof Profile>;
export const Profiles = z.array(Profile);

export type ResolvedTarget =
  | { status: "ok"; threadId: string; profile: VoiceProfile | null }
  | { status: "forbidden" | "unknown" };

/** Parses the setting. A broken setting disables profiles instead of breaking calls. */
export function parseProfiles(raw: string | undefined, warn: (message: string) => void): VoiceProfile[] {
  if (!raw?.trim()) return [];
  try {
    return Profiles.parse(JSON.parse(raw));
  } catch (error) {
    // The message names fields, not values: instructions stay out of logs.
    const issues = error instanceof z.ZodError ? error.issues.map(issue => issue.path.join(".")).join(", ") : "invalid JSON";
    warn(`voice profiles ignored: ${issues}`);
    return [];
  }
}

export function resolveTarget(target: string, profiles: VoiceProfile[]): ResolvedTarget {
  if (/^thr_[a-z0-9]+$/u.test(target)) {
    return { status: "ok", threadId: target, profile: profiles.find(p => p.threads.includes(target)) ?? null };
  }
  if (/^tgt_[a-z0-9_]+$/u.test(target)) {
    for (const profile of profiles) {
      const link = profile.integrations.find(i => i.targetId === target);
      if (link) return { status: "ok", threadId: link.threadId, profile };
    }
    return { status: "forbidden" };
  }
  return { status: "unknown" };
}

export function publicProfile(profile: VoiceProfile | null) {
  return profile ? { profileId: profile.profileId, revision: profile.revision, name: profile.name } : null;
}

export const ADDRESS_FORMS = ["formal", "informal"] as const;

/**
 * How the model addresses the caller, from the user's own settings: an optional name
 * and the informal form. Empty settings add nothing, so the default stays neutral.
 */
export function addressInstruction(name: string | undefined, form: string | undefined, language: string): string {
  const clean = (name ?? "").replace(/[\p{Cc}"«»“”<>{}\[\]`]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60);
  const ru = language === "ru";
  const parts: string[] = [];
  if (clean) parts.push(ru ? `Собеседника зовут ${clean}. Можно обращаться по имени.` : `The caller's name is ${clean}. You may address them by name.`);
  if (form === "informal") parts.push(ru ? "Обращайся к собеседнику на «ты»." : "Use the informal form of address where the language has one.");
  return parts.join(" ");
}
