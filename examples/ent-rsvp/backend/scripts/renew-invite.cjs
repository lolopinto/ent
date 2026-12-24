const { randomBytes } = require("node:crypto");
require("../config/init.cjs");
const { DB } = require("@snowtop/ent");

async function renewInvite(guestId) {
  const code = randomBytes(32).toString("base64url");
  // Reset the invitation age and bind it to the guest's current email in one write.
  const { rows } = await DB.getInstance().getPool().query(
    `UPDATE auth_codes AS invite
        SET code = $2, email_address = guest.email_address, sent_code = false,
            created_at = now() AT TIME ZONE 'UTC',
            updated_at = now() AT TIME ZONE 'UTC'
       FROM guests AS guest JOIN events AS event ON event.id = guest.event_id
      WHERE invite.guest_id = guest.id AND guest.id = $1
        AND guest.email_address <> '' AND event.slug <> ''
      RETURNING event.slug, invite.email_address`,
    [guestId, code],
  );
  if (!rows.length) {
    throw new Error("No invitation found with a guest email and event slug.");
  }
  const params = new URLSearchParams({ email: rows[0].email_address, code });
  return `/events/${encodeURIComponent(rows[0].slug)}/rsvp?${params}`;
}

if (process.argv.length !== 3) {
  console.error("Usage: npm run renew-invite -- <guest-uuid>");
  process.exitCode = 1;
} else {
  renewInvite(process.argv[2])
    .then((path) => console.log(path))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(() => DB.getInstance().endPool());
}
