import {
  AllowIfViewerIsEntPropertyRule,
  AlwaysDenyRule,
  ID,
  loadRow,
  PrivacyPolicy,
  query,
} from "@snowtop/ent";
import { sensitiveValue } from "@snowtop/ent/core/clause";
import { AuthCodeBase } from "#src/ent/internal";

const inviteLifetimeMs = 30 * 24 * 60 * 60 * 1000;

export class AuthCode extends AuthCodeBase {
  getPrivacyPolicy(): PrivacyPolicy<this> {
    return {
      rules: [
        new AllowIfViewerIsEntPropertyRule<AuthCode>("guestId"),
        AlwaysDenyRule,
      ],
    };
  }

  static async verifyInvite(
    emailAddress: string,
    code: string,
  ): Promise<ID | null> {
    // Only accept 32-byte base64url invitations, including on existing databases.
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) {
      return null;
    }
    const row = await loadRow({
      tableName: "auth_codes",
      clause: query.And(
        query.Eq("email_address", emailAddress),
        query.Eq("code", sensitiveValue(code)),
        query.Greater(
          "created_at",
          new Date(Date.now() - inviteLifetimeMs).toISOString(),
        ),
      ),
      fields: ["guest_id"],
    });
    return row?.guest_id ?? null;
  }
}
