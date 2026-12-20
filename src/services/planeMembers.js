// Pintu masuk ESM untuk mapping member Plane. Implementasi: d2d-client/server/planeMembers.cjs.
import planeMembers from '../../d2d-client/server/planeMembers.cjs';

export const {
  DEFAULT_PLANE_MEMBERS_PATH,
  getPlaneUserId,
  isPlaneUuid,
  loadPlaneMembers,
  validatePlaneMembers,
} = planeMembers;

/**
 * Menentukan task Plane siapa yang boleh dibaca pemohon. Fail-closed.
 * - Default selalu task milik pemohon sendiri, termasuk untuk lead.
 * - Member lain atau seluruh tim hanya untuk role "lead".
 */
export function resolvePlaneAccess(membersConfig, { requesterId, targetUserId = null, team = false } = {}) {
  if (!membersConfig?.ok) {
    return { ok: false, error: membersConfig?.error || 'Mapping member Plane belum siap.' };
  }
  const cleanId = String(requesterId ?? '').trim();
  const requester = Object.hasOwn(membersConfig.members, cleanId) ? membersConfig.members[cleanId] : null;
  if (!requester) {
    return { ok: false, error: 'Akun Discord ini belum dipetakan ke akun Plane.' };
  }
  const wantsOther = Boolean(targetUserId) && targetUserId !== cleanId;
  if ((team || wantsOther) && requester.role !== 'lead') {
    return { ok: false, forbidden: true, error: 'Anda hanya dapat melihat task Plane milik sendiri.' };
  }
  if (targetUserId) {
    return Object.hasOwn(membersConfig.members, targetUserId)
      ? { ok: true, userIds: [targetUserId] }
      : { ok: false, error: 'Member tersebut belum dipetakan ke akun Plane.' };
  }
  return { ok: true, userIds: team ? Object.keys(membersConfig.members) : [cleanId] };
}
