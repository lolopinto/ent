-- ent schema snapshot format: 2
CREATE TABLE alembic_version (
    version_num VARCHAR(32) NOT NULL,
    CONSTRAINT alembic_version_pkc PRIMARY KEY (version_num)
);

DO $ent$
DECLARE
    req record;
    installed record;
    install_version text;
    deps name[];
    missing text;
    blocked text;
    progress boolean;
BEGIN
    LOOP
        progress := false;
        blocked := NULL;
        FOR req IN SELECT * FROM (VALUES
            ('postgis', NULL, 'public')
        ) AS requested(pkg, pin, dest) ORDER BY pkg COLLATE "C"
        LOOP
            SELECT e.extversion, n.nspname INTO installed
            FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
            WHERE e.extname = req.pkg;
            IF FOUND THEN
                IF (req.pin IS NOT NULL AND installed.extversion <> req.pin)
                    OR (req.dest IS NOT NULL AND installed.nspname <> req.dest) THEN
                    RAISE EXCEPTION USING MESSAGE = 'schema.sql requires db extension "' || req.pkg ||
                        '" version ' || coalesce(req.pin, 'any') || ' in schema ' || coalesce(req.dest, 'any'),
                        DETAIL = 'Installed version: ' || installed.extversion || ', schema: ' || installed.nspname;
                END IF;
                CONTINUE;
            END IF;

            SELECT v.version, v.requires INTO install_version, deps
            FROM pg_catalog.pg_available_extensions a JOIN pg_catalog.pg_available_extension_versions v
                ON v.name = a.name AND v.version = coalesce(req.pin, a.default_version)
            WHERE a.name = req.pkg;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING MESSAGE = 'Missing extension package ' || req.pkg ||
                    ' version ' || coalesce(req.pin, 'default');
            END IF;
            -- Earlier install scripts can have requirements absent from the final version.
            IF EXISTS (
                SELECT FROM pg_catalog.pg_extension_update_paths(req.pkg) p
                JOIN pg_catalog.pg_available_extension_versions v ON v.name = req.pkg AND v.version = p.source
                WHERE p.target = install_version AND p.path IS NOT NULL
                    AND NOT (v.requires <@ coalesce(deps, '{}'::name[]))
            ) THEN
                RAISE EXCEPTION USING MESSAGE = 'cannot verify installation prerequisites for ' ||
                    req.pkg || ' version ' || install_version;
            END IF;
            SELECT dep INTO missing FROM pg_catalog.unnest(deps) dep
            WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_extension e WHERE e.extname = dep)
            ORDER BY dep LIMIT 1;
            IF FOUND THEN
                blocked := pg_catalog.concat_ws(', ', blocked, req.pkg || ' requires ' || missing);
                CONTINUE;
            END IF;
            EXECUTE 'CREATE EXTENSION ' || pg_catalog.quote_ident(req.pkg) ||
                ' WITH VERSION ' || pg_catalog.quote_literal(install_version) ||
                coalesce(' SCHEMA ' || pg_catalog.quote_ident(req.dest), '');
            progress := true;
        END LOOP;
        -- Recheck newly installed extensions against the declared constraints.
        EXIT WHEN blocked IS NULL AND NOT progress;
        IF NOT progress THEN
            RAISE EXCEPTION USING MESSAGE = 'Missing or cyclic extension prerequisite: ' || blocked;
        END IF;
    END LOOP;
END
$ent$;

CREATE TABLE assoc_edge_config (
    edge_type UUID NOT NULL,
    edge_name TEXT NOT NULL,
    symmetric_edge BOOLEAN DEFAULT 'false' NOT NULL,
    inverse_edge_type UUID,
    edge_table TEXT NOT NULL,
    created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    CONSTRAINT assoc_edge_config_edge_type_pkey PRIMARY KEY (edge_type),
    CONSTRAINT assoc_edge_config_inverse_edge_type_fkey FOREIGN KEY(inverse_edge_type) REFERENCES assoc_edge_config (edge_type) ON DELETE RESTRICT,
    CONSTRAINT assoc_edge_config_unique_edge_name UNIQUE (edge_name)
);

CREATE TABLE place_reviews (
    id UUID NOT NULL,
    created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    place_id UUID NOT NULL,
    reviewer_id UUID NOT NULL,
    rating INTEGER NOT NULL,
    body TEXT,
    CONSTRAINT place_reviews_id_pkey PRIMARY KEY (id)
);

CREATE TABLE place_reviews_edges (
    id1 UUID NOT NULL,
    id1_type TEXT NOT NULL,
    edge_type UUID NOT NULL,
    id2 UUID NOT NULL,
    id2_type TEXT NOT NULL,
    time TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    data TEXT,
    CONSTRAINT place_reviews_edges_id1_edge_type_id2_pkey PRIMARY KEY (id1, edge_type, id2)
);

CREATE INDEX place_reviews_edges_time_idx ON place_reviews_edges (time);

CREATE TABLE places (
    id UUID NOT NULL,
    created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT,
    website TEXT,
    category TEXT NOT NULL,
    creator_id UUID NOT NULL,
    location "public".geography(Point,4326) NOT NULL,
    CONSTRAINT places_id_pkey PRIMARY KEY (id),
    CONSTRAINT places_unique_slug UNIQUE (slug)
);

CREATE INDEX places_location_gist ON places USING gist (location);

CREATE TABLE user_created_places_edges (
    id1 UUID NOT NULL,
    id1_type TEXT NOT NULL,
    edge_type UUID NOT NULL,
    id2 UUID NOT NULL,
    id2_type TEXT NOT NULL,
    time TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    data TEXT,
    CONSTRAINT user_created_places_edges_id1_edge_type_id2_pkey PRIMARY KEY (id1, edge_type, id2)
);

CREATE INDEX user_created_places_edges_time_idx ON user_created_places_edges (time);

CREATE TABLE user_favorite_places_edges (
    id1 UUID NOT NULL,
    id1_type TEXT NOT NULL,
    edge_type UUID NOT NULL,
    id2 UUID NOT NULL,
    id2_type TEXT NOT NULL,
    time TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    data TEXT,
    CONSTRAINT user_favorite_places_edges_id1_edge_type_id2_pkey PRIMARY KEY (id1, edge_type, id2)
);

CREATE INDEX user_favorite_places_edges_time_idx ON user_favorite_places_edges (time);

CREATE TABLE user_place_reviews_edges (
    id1 UUID NOT NULL,
    id1_type TEXT NOT NULL,
    edge_type UUID NOT NULL,
    id2 UUID NOT NULL,
    id2_type TEXT NOT NULL,
    time TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    data TEXT,
    CONSTRAINT user_place_reviews_edges_id1_edge_type_id2_pkey PRIMARY KEY (id1, edge_type, id2)
);

CREATE INDEX user_place_reviews_edges_time_idx ON user_place_reviews_edges (time);

CREATE TABLE users (
    id UUID NOT NULL,
    created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    updated_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    bio TEXT,
    CONSTRAINT users_id_pkey PRIMARY KEY (id),
    CONSTRAINT users_unique_slug UNIQUE (slug)
);

INSERT INTO assoc_edge_config(edge_name, edge_type, edge_table, symmetric_edge, inverse_edge_type, created_at, updated_at) VALUES('PlaceToFansEdge', '2896184f-1cf4-449a-86e9-ee264654bdd3', 'user_favorite_places_edges', false, 'edbb8c18-80d2-40b6-874a-5350a5e5506a', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'),
('PlaceToReviewsEdge', '52594665-1d66-428f-a35d-cbfe162aef9b', 'place_reviews_edges', false, NULL, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'),
('UserToCreatedPlacesEdge', '9fcba9cd-1a85-4de4-bdc2-e279fccd0ed8', 'user_created_places_edges', false, NULL, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'),
('UserToFavoritePlacesEdge', 'edbb8c18-80d2-40b6-874a-5350a5e5506a', 'user_favorite_places_edges', false, '2896184f-1cf4-449a-86e9-ee264654bdd3', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'),
('UserToPlaceReviewsEdge', 'f5554d92-2939-47d1-86ef-8a6b4f1c8bad', 'user_place_reviews_edges', false, NULL, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC') ON CONFLICT DO NOTHING;
