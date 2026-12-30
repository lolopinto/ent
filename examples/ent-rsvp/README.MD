This builds a simple event rsvp website using the framework.

The front end code is located in the `ent-rsvp-web` folder and the backend code which uses the `Ent` framework is in the `backend` folder.

# Frontend

Uses [NextJs](https://nextjs.org/) and [Relay](https://relay.dev/).

Currently using an old version of Relay so don't have the recent [bells and whistles](https://relay.dev/blog/2021/03/09/introducing-relay-hooks).

# Backend

There are 8 different node types supported:

* `User`: User object. Represents someone who can create an account and login
* `Event`: Represents an event such as a wedding
* `EventActivity`: Represents activities associated with an Event such as
  * welcome dinner
  * reception
  * closing brunch
* `GuestGroup`: Represents one or more people invited to an event e.g. one person, a couple, family etc.
* `Guest`: Represents a guest invited. Each Guest is part of a Guest Group.
* `Address`: Represents the address associated with an activity
* `GuestData`: Represents the data associated with a Guest's RSVP to an event activity.
* `AuthCode`: represents the auth code which is pregenerated for each guest which allows a guest to login and rsvp for everyone in their party.

Diving into the code here shows usage of all the supprted features of the Ent framework. For example:

* [Groups and Edges](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/schema/event_activity.ts#L48-L97)
* [File Uploads](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/graphql/mutations/import_guests.ts)
* [Custom](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/graphql/resolvers/event.ts) [Query](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/graphql/resolvers/viewer.ts)
* [Custom Mutation](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/graphql/mutations/auth/auth.ts)
* Custom relatively complex Privacy policies:
  * [EventActivity](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/event_activity.ts#L22)
  * [GuestGroup](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/guest_group.ts#L30)
  * [Guest](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/guest.ts#L12)
  * [EditEventActivityRsvpStatusAction](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/event_activity/actions/edit_event_activity_rsvp_status_action.ts#L25-L46)
* Custom Edge Data:
  * [Event Activity to Atttending Edge](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/event_activity/query/event_activity_to_attending_query.ts#L8) for dietary restrictions
  * [Guest to Attending Activities Edge](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/guest/query/guest_to_attending_events_query.ts#L8)
* [Polymorphic field](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/schema/address.ts#L21)
* [Unique Constraint multiple fields](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/schema/auth_code.ts#L34)
* Action Only Fields:
  * [EventActivity creating Address](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/schema/event.ts#L24) seen in use at https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/event_activity/actions/create_event_activity_action.ts#L23-L33
  * [GuestGroup creating multiple Guests](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/schema/guest_group.ts#L22) seen in use at https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/guest_group/actions/create_guest_group_action.ts#L49-L68 
* [Schema hidden from GraphQL](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/schema/guest_data.ts#L11)
* [Storing an id the data field of an edge to create a 3-way edge](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/ent/event_activity/actions/edit_event_activity_rsvp_status_action.ts#L49-L83)

## Authentication

The backend uses two GraphQL mutations. Organizers call `authUser` with an email
address and password. Guests call `authGuest` with the email and code from an
invitation. Both return a viewer and a 30-day JWT. Send it as
`Authorization: Bearer <token>` on subsequent requests. The [custom request
context](backend/src/context/context.ts) verifies the token and loads the
corresponding user or guest for each request.

Set `JWT_SECRET` at runtime to a cryptographically random value of at least 32
bytes. Production requires it. Local development and tests generate a temporary
key at startup if it is unset. Restarting with a new key signs everyone out.

### Guest CSV uploads

For cross-origin uploads, set `RSVP_WEB_ORIGIN` on the backend to the exact
origin of your web app, including the scheme and port, without a trailing
slash. Development defaults to `http://localhost:3000`. In production only
same-origin uploads work until you configure this value. The Relay client
sends `GraphQL-Require-Preflight: true` on multipart requests.

### Guest invitations

Creating a guest with an email address generates a random, URL-safe code.
This example does not send email. To try a link locally, use the guest's event
slug and the email address and code in the matching `auth_codes` row. URL-encode
the email address, including any plus sign.

```text
/events/<event-slug>/rsvp?email=<encoded-email>&code=<code>
```

Anyone with the link can RSVP for the guest's party. Keep it private. Guests
can reopen it for 30 days from creation while the guest's email still matches.
The web app removes the email and code from the address bar after login.

Clients that used `authAny` should call the matching mutation directly. Existing
sessions and six-digit invitations are invalid. Sign in again as an organizer
or use a fresh invitation for a guest.

### Renew a guest invitation

For a legacy, expired, or misplaced link, run the following from `backend` with
the same environment as the server. Both load `.env` and `ent.yml`. An exported
`DB_CONNECTION_STRING` takes precedence over both files. Set `GUEST_ID` to the
guest UUID from `guests.id`. The guest must have an existing invitation, a
current email address and an event with a slug.

```sh
npm run renew-invite -- "$GUEST_ID"
```

The command prints a private path. Prepend your web app's origin and share the
link only with that guest. The old link stops working immediately and the new
one lasts 30 days. Renewal preserves the guest, their RSVPs and existing signed-in
sessions. It does not send email.

## Running locally

* Create database via `createdb ent-rsvp`
* Run `npm run upgrade` to upgrade the database
* Create `.env.local` with `NEXT_PUBLIC_RELAY_ENDPOINT=http://localhost:4000/graphql`
* Run `npm run dev` from `ent-rsvp-web` for the web
* Run `npm run start-fast` from `backend` to start the web server.

## Local codegen and builds

From `backend`, run `npm run codegen` with the repository's Go and Python
dependencies installed. The local CLI uses the source mapping in
`tsconfig.codegen.json` to share a single Ent instance with the schema.
The example uses APIs added since the pinned release. Install the local build
before compiling or testing the app.

```shell
npm --prefix ../../../ts run prepare-code
npm install --no-save --ignore-scripts --install-links ../../../ts/dist
npm run compile
```

## Docker migrations

With the package built, run the following from `backend`.

```shell
docker build --build-context ent-dist=../../../ts/dist .
```

Keep database credentials out of the build. Run `tsent upgrade` once as a
release job using the built image with `DB_CONNECTION_STRING` supplied at runtime.
Start the app with the same database configuration after the migration succeeds.
