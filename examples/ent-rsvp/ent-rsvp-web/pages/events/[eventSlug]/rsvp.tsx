import { Fragment, useState, useEffect, useMemo } from "react";
import Layout from "../../../src/components/layout";
import { useRouter } from "next/router";
import createEnvironment from "../../../src/initRelayEnvironment";
import authGuest from "../../../src/mutations/authGuest";
import Alert from "react-bootstrap/Alert";
import Card from "react-bootstrap/Card";
import {
  rsvpPageQuery as rsvpQueryOp,
  rsvpPageQuery$data,
} from "../../../src/__generated__/rsvpPageQuery.graphql";
import { QueryRenderer } from "react-relay";
import query from "../../../src/queries/rsvpPage";
import Row from "react-bootstrap/Row";
import Col from "react-bootstrap/Col";
import { DateTime } from "luxon";
import Address from "../../../src/components/address";
import Container from "react-bootstrap/Container";
import Form from "react-bootstrap/Form";

import { MdEdit, MdRestaurantMenu } from "react-icons/md";
import guestEdit from "../../../src/mutations/guestEdit";
import eventActivityRsvp from "../../../src/mutations/eventActivityRsvpStatusEdit";
import { Button } from "react-bootstrap";
import Link from "next/link";
import {
  invitationFailure,
  parseInvitation,
  useSession,
} from "../../../src/session";

const environment = createEnvironment();

export default function Rsvp() {
  const router = useRouter();
  const { eventSlug, email, code } = router.query;
  const invitation = useMemo(() => parseInvitation(email, code), [email, code]);
  const [failure, setFailure] = useState<"invalid" | "retry" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [session, setSession] = useSession();

  useEffect(() => {
    if (
      !router.isReady ||
      !eventSlug ||
      !invitation ||
      invitation === "incomplete"
    ) {
      return;
    }
    // A new invitation can refer to another event even for the same email.
    setFailure(null);
    const login = authGuest(
      environment,
      invitation,
      (response, errors) => {
        if (errors || !response?.authGuest) {
          setFailure("retry");
          return;
        }
        setSession(response.authGuest.token, response.authGuest.viewer);
        // Drop the credentials from history and load the new guest in a fresh Relay store.
        window.location.replace(window.location.pathname);
      },
      (error) => setFailure(invitationFailure(error)),
    );
    return () => login.dispose();
  }, [router.isReady, eventSlug, invitation, setSession, attempt]);

  // Never fall back to an existing guest while processing an invitation.
  if (!router.isReady || typeof eventSlug !== "string") {
    return null;
  }
  if (invitation) {
    return (
      <Layout allowLoggedout>
        {invitation === "incomplete" || failure === "invalid" ? (
          <Alert variant="danger">
            This invitation is incomplete, invalid, or expired. Open the full
            link from your invitation or ask the organizer for a new one.
          </Alert>
        ) : failure === "retry" ? (
          <Alert variant="warning">
            We couldn’t check your invitation. Please try again.{" "}
            <Button
              variant="outline-dark"
              size="sm"
              onClick={() => setAttempt((n) => n + 1)}
            >
              Try again
            </Button>
          </Alert>
        ) : (
          <p>Checking your invitation…</p>
        )}
      </Layout>
    );
  }

  return (
    <Layout allowLoggedout>
      {session?.viewer?.guest ? (
        <QueryRenderer<rsvpQueryOp>
          environment={environment}
          query={query}
          variables={{ slug: eventSlug }}
          render={renderRsvpPage}
        />
      ) : (
        <GuestSignIn />
      )}
    </Layout>
  );
}

function GuestSignIn() {
  return (
    <Alert variant="info">
      Open your invitation link to sign in again. If it has expired, ask the
      organizer for a new link.
    </Alert>
  );
}

interface homeArgs {
  error: Error | null;
  props: rsvpPageQuery$data;
  retry: () => void;
}

function renderRsvpPage(args: homeArgs) {
  const { error, props, retry } = args;

  if (error) {
    console.error(error);
    return "Error. sadness";
  }
  if (!props) {
    return null;
  }

  if (!props.viewer?.guest) {
    return <GuestSignIn />;
  }
  if (!props.event || !props.viewer.guest.guestGroup) {
    return <Alert variant="danger">This event is unavailable.</Alert>;
  }
  const eventId = props.event.id;
  if (
    !props.viewer.guest.guestGroup.invitedActivities.nodes.every(
      (node) => node.event?.id === eventId,
    )
  ) {
    console.error("invalid event. sadness");
    return null;
  }
  return <RsvpPage props={props} reloadData={retry} />;
}

function RsvpPage(arg: { props: rsvpPageQuery$data; reloadData }) {
  const activities = arg.props.viewer.guest.guestGroup.invitedActivities.nodes;

  const guests = arg.props.viewer.guest.guestGroup.guests.nodes;

  return (
    <Fragment>
      {activities.map((activity, i) => (
        <Card style={{ paddingLeft: "10px" }} key={i}>
          <Card.Title>
            {DateTime.fromISO(activity.startTime as string).toFormat(
              "yyyy LLL dd",
            )}
          </Card.Title>
          <Card.Body>
            <Row>
              <Col>
                {activity.name}
                <Address activity={activity} />
                <Time activity={activity} />
              </Col>
              <Col>
                {guests.map((guest, i) => (
                  <Guest
                    key={i}
                    guest={guest}
                    activity={activity}
                    reloadData={arg.reloadData}
                  />
                ))}
              </Col>
            </Row>
          </Card.Body>
        </Card>
      ))}
    </Fragment>
  );
}

function Time({ activity }) {
  if (!activity.endTime) {
    return (
      <Fragment>
        {DateTime.fromISO(activity.startTime as string).toFormat("HH:mm ZZZZ")}
      </Fragment>
    );
  }

  return (
    <Fragment>
      {DateTime.fromISO(activity.startTime as string).toFormat("HH:mm ZZZZ")}
      to {DateTime.fromISO(activity.endTime as string).toFormat("HH:mm ZZZZ")}
    </Fragment>
  );
}

function Guest({ guest, activity, reloadData }) {
  const [name, setName] = useState(guest.name);
  const [editingName, setEditingName] = useState(false);
  const [editingDietaryRestrictions, setEditingDietaryRestrictions] =
    useState(false);
  const [dietaryRestrictions, setDietaryRestrictions] = useState("");
  const [attendingVariant, setAttendingVariant] = useState("outline-danger");
  const [declinedVariant, setDeclinedVariant] = useState("outline-danger");

  useEffect(() => {
    // TODO this should be using rsvpStatusFor or a custom query that figures out how to fetch the
    // rsvp status for all the right people
    // we can fetch the extra data in a custom query
    // alas, rsvpStatusFor doesn't work for dietary restrictions so probably a custom filter somewhere
    // so that we don't need to fetch extra data multiple times
    //
    let attendingEdge = guest.attending.edges.find(
      (edge) => edge.node.id === activity.id,
    );
    setAttendingVariant(attendingEdge ? "danger" : "outline-danger");

    let declined = guest.declined.nodes.find((node) => node.id === activity.id);
    setDeclinedVariant(declined ? "danger" : "outline-danger");

    if (attendingEdge) {
      setDietaryRestrictions(attendingEdge.dietaryRestrictions || "");
    }

    if (guest) {
      setName(guest.name);
    }
  }, [guest]);

  const rsvp = (input) => {
    eventActivityRsvp(
      environment,
      {
        id: activity.id,
        guestId: guest.id,
        rsvpStatus: input,
      },
      function (r, errs) {
        if (errs && errs.length) {
          return console.error(errs);
        }
        reloadData();
      },
    );
  };

  const cancelNameChange = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setEditingName(false);
  };

  const cancelDietaryRestrictions = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setEditingDietaryRestrictions(false);
  };

  const saveName = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setEditingName(false);

    guestEdit(
      environment,
      {
        id: guest.id,
        name: name,
      },
      function (r, errs) {
        if (errs && errs.length) {
          return console.error(errs);
        }
        reloadData();
      },
    );
  };

  const saveDietaryRestrictions = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setEditingDietaryRestrictions(false);

    eventActivityRsvp(
      environment,
      {
        id: activity.id,
        guestId: guest.id,
        rsvpStatus: "ATTENDING",
        dietaryRestrictions: dietaryRestrictions,
      },
      function (r, errs) {
        if (errs && errs.length) {
          return console.error(errs);
        }
        reloadData();
      },
    );
  };

  return (
    <Container>
      {editingName && (
        <Fragment>
          <Form>
            <Form.Group controlId="name">
              <Form.Control
                size="sm"
                autoFocus
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </Form.Group>
          </Form>
          <Link href="#" onClick={cancelNameChange}>
            Cancel
          </Link>{" "}
          <Link href="#" onClick={saveName}>
            Save
          </Link>
        </Fragment>
      )}
      {editingDietaryRestrictions && (
        <Fragment>
          <Form>
            <Form.Group controlId="dietaryRestrictions">
              <Form.Control
                size="sm"
                autoFocus
                type="text"
                value={dietaryRestrictions}
                onChange={(e) => setDietaryRestrictions(e.target.value)}
                required
              />
            </Form.Group>
            <Form.Text>
              Please let us know if you have any dietary restrictions.
            </Form.Text>
          </Form>
          <Link href="#" onClick={cancelDietaryRestrictions}>
            Cancel
          </Link>{" "}
          <Link href="#" onClick={saveDietaryRestrictions}>
            Save
          </Link>
        </Fragment>
      )}
      <div>
        {!editingName && (
          <Fragment>
            {name}
            <MdEdit onClick={() => setEditingName(true)} />
            <MdRestaurantMenu
              onClick={() => setEditingDietaryRestrictions(true)}
            />
          </Fragment>
        )}
      </div>
      <Row>
        <Button
          size="sm"
          variant={attendingVariant}
          onClick={() => rsvp("ATTENDING")}
        >
          Will Attend
        </Button>
        <Button
          size="sm"
          variant={declinedVariant}
          onClick={() => rsvp("DECLINED")}
        >
          Will Not Attend
        </Button>
      </Row>
    </Container>
  );
}
