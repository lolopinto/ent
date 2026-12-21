import { useCallback, useEffect, useState } from "react";

// The previous session format used tokens without a user or guest kind.
const LOGGED_IN_CREDS = "rsvp_session_v2";

interface Viewer {
  guest: {
    id: string;
    // not really null but nullable because gql
    emailAddress: string | null;
  } | null;
  user: {
    id: string;
  } | null;
}

interface LoggedinCreds {
  token: string;
  viewer: Viewer;
}

export function getStoredCreds(): LoggedinCreds | null {
  if (typeof window === "undefined") {
    return null;
  }

  const storedCreds = window.localStorage.getItem(LOGGED_IN_CREDS);
  if (!storedCreds) {
    return null;
  }

  try {
    return JSON.parse(storedCreds) as LoggedinCreds;
  } catch {
    return null;
  }
}

// Organizer queries select user and the RSVP query selects guest.
// A missing field says nothing about the session. An explicit null does.
export function reconcileViewer(
  session: LoggedinCreds,
  viewer: Partial<Viewer> | null | undefined,
) {
  const kind = session.viewer.user ? "user" : "guest";
  const anonymous = viewer === null || viewer?.[kind] === null;
  if (!anonymous) {
    return;
  }
  // A delayed response must not log out a newer session.
  if (getStoredCreds()?.token !== session.token) {
    return;
  }
  window.localStorage.removeItem(LOGGED_IN_CREDS);
  // Discard Relay's cached data along with the invalid credentials.
  window.location.replace(
    kind === "user" ? "/login" : window.location.pathname,
  );
}

export function parseInvitation(
  email: string | string[] | undefined,
  code: string | string[] | undefined,
) {
  if (email === undefined && code === undefined) {
    return null;
  }
  if (
    typeof email !== "string" ||
    !email.trim() ||
    typeof code !== "string" ||
    !code.trim()
  ) {
    return "incomplete";
  }
  return { emailAddress: email, code };
}

// Relay attaches GraphQL errors to the network error when a non-null
// mutation fails. Only an explicit rejection means the link is invalid.
export function invitationFailure(
  error: Error & {
    source?: { errors?: { extensions?: { code?: string } }[] };
  },
) {
  return error.source?.errors?.some(
    (e) => e.extensions?.code === "INVALID_INVITATION",
  )
    ? "invalid"
    : "retry";
}

export function useSession(): [
  null | LoggedinCreds,
  (t: string, v: Viewer) => void,
  () => void,
] {
  const [creds, setCreds] = useState<LoggedinCreds | null>(null);

  useEffect(() => {
    setCreds(getStoredCreds());
  }, []);

  const setCredsPublicAPI = useCallback((token: string, viewer: Viewer) => {
    const nextCreds = { token, viewer };
    setCreds(nextCreds);
    window.localStorage.setItem(LOGGED_IN_CREDS, JSON.stringify(nextCreds));
  }, []);

  const clearSession = useCallback(() => {
    setCreds(null);
    window.localStorage.removeItem(LOGGED_IN_CREDS);
  }, []);

  return [creds, setCredsPublicAPI, clearSession];
}
