import { Place } from "../ent/place.js";
import { DB, IDViewer } from "@snowtop/ent";
import { geoPoint } from "@snowtop/ent-postgis";
import CreatePlaceAction from "../ent/place/actions/create_place_action.js";
import CreatePlaceReviewAction, {
  type PlaceReviewCreateInput,
} from "../ent/place_review/actions/create_place_review_action.js";
import { PlaceCategory } from "../ent/generated/types.js";
import CreateUserAction from "../ent/user/actions/create_user_action.js";
import FavoritePlace from "../ent/user/actions/favorite_place.js";
import { nearbyPlaces } from "./nearby_places.js";

const dbTest = process.env.POSTGRES_TEST_DB ? test : test.skip;
const bootstrapViewer = new IDViewer("local-guide-bootstrap");

function uniqueSuffix() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function seededCenter(seed: string) {
  let hash = 0;
  for (const char of seed) {
    hash = (hash * 33 + char.charCodeAt(0)) >>> 0;
  }
  return geoPoint(
    -124 + (hash % 1000) / 1000,
    36 + (Math.floor(hash / 1000) % 1000) / 1000,
  );
}

describe("local guide nearby search integration", () => {
  dbTest("creates places with reviews and favorites, then loads nearby places", async () => {
    // Verify the selected test database before issuing any writes.
    const { config } = DB.getInstance().db;
    expect(config.host).toBe("localhost");
    expect(config.port).toBe(Number(process.env.POSTGRES_PORT || 54329));
    expect(config.database).toBe(process.env.POSTGRES_TEST_DB);
    const target = await DB.getInstance().getPool().query(
      "SELECT current_database() AS name",
    );
    expect(target.rows[0].name).toBe(process.env.POSTGRES_TEST_DB);
    expect(DB.getInstance().db.postgresDriver).toBe(
      process.env.ENT_POSTGRES_DRIVER ?? "pg",
    );
    const suffix = uniqueSuffix();
    const center = seededCenter(suffix);
    const nearbyCenter = geoPoint(
      center.longitude + 0.001,
      center.latitude + 0.001,
    );
    const farCenter = geoPoint(center.longitude + 0.03, center.latitude + 0.03);

    const creator = await CreateUserAction.create(bootstrapViewer, {
      name: `Creator ${suffix}`,
      slug: `creator-${suffix}`,
    }).saveX();
    const fan = await CreateUserAction.create(bootstrapViewer, {
      name: `Fan ${suffix}`,
      slug: `fan-${suffix}`,
    }).saveX();

    const creatorViewer = new IDViewer(creator.id);
    const fanViewer = new IDViewer(fan.id);

    const exactPlace = await CreatePlaceAction.create(creatorViewer, {
      name: `Cafe ${suffix}`,
      slug: `cafe-${suffix}`,
      category: PlaceCategory.Coffee,
      description: "Closest coffee shop",
      website: "https://example.com/cafe",
      location: center,
    }).saveX();
    const nearbyPlace = await CreatePlaceAction.create(creatorViewer, {
      name: `Roaster ${suffix}`,
      slug: `roaster-${suffix}`,
      category: PlaceCategory.Coffee,
      description: "Still walkable",
      location: nearbyCenter,
    }).saveX();
    await CreatePlaceAction.create(creatorViewer, {
      name: `Museum ${suffix}`,
      slug: `museum-${suffix}`,
      category: PlaceCategory.Museum,
      description: "Wrong category",
      location: center,
    }).saveX();
    await CreatePlaceAction.create(creatorViewer, {
      name: `Far Cafe ${suffix}`,
      slug: `far-cafe-${suffix}`,
      category: PlaceCategory.Coffee,
      description: "Outside the search radius",
      location: farCenter,
    }).saveX();

    const reviewInput: PlaceReviewCreateInput = {
      placeId: exactPlace.id,
      rating: 5,
      body: "Worth the walk",
    };
    const review = await CreatePlaceReviewAction.create(
      fanViewer,
      reviewInput,
    ).saveX();
    await FavoritePlace.create(fanViewer, fan)
      .addFavoritePlace(exactPlace.id)
      .builder.saveX();

    // The generated policy allows a viewer with the entity's own ID.
    const reloaded = await Place.loadX(
      new IDViewer(exactPlace.id),
      exactPlace.id,
    );
    expect(reloaded.location).toEqual(exactPlace.location);
    expect(reloaded.location.srid).toBe(4326);

    const rows = await nearbyPlaces({
      center,
      radiusMeters: 500,
      category: "coffee",
      limit: 5,
    });

    expect(rows.map((row) => row.id)).toEqual([exactPlace.id, nearbyPlace.id]);
    expect(rows[0].distance_meters).toBeCloseTo(0, 6);
    expect(rows[1].distance_meters).toBeGreaterThan(rows[0].distance_meters);

    expect(exactPlace.location.longitude).toBeCloseTo(center.longitude, 6);
    expect(exactPlace.location.latitude).toBeCloseTo(center.latitude, 6);

    const fans = await exactPlace.queryFans().queryIDs();
    expect(fans).toEqual([fan.id]);

    const reviews = await exactPlace.queryReviews().queryIDs();
    expect(reviews).toEqual([review.id]);
  });
});
