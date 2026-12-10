# Discogs Integration

## Overview

The Discogs integration allows you to import album, track, and work metadata from Discogs releases into your local music library. This feature enables you to:

- Import album metadata from Discogs releases
- Map local tracks to Discogs tracks
- Link imported tracks to works
- Update album and track metadata with Discogs data

## API Endpoint

### POST `/api/music/albums/:ratingKey/discogs-import`

Import Discogs metadata for a specific album.

#### Request Body

```json
{
  "url": "https://www.discogs.com/release/123456",
  "apply": false,
  "trackMappings": [],
  "excludedCreditKeys": []
}
```

#### Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `url` | string | Discogs release URL (required) |
| `apply` | boolean | Whether to apply changes to the database (default: false) |
| `trackMappings` | array | Track mapping configuration |
| `excludedCreditKeys` | array | Credit keys to exclude |
| `performerComposerKey` | string | Preview performer key to use as composer; omit for automatic matching or use an empty string to disable it |

#### Response

```json
{
  "success": true,
  "data": {
    "discogs": {
      "sourceKind": "release",
      "releaseId": 123456,
      "title": "Album Title",
      "artist": "Artist Name",
      "tracks": [...],
      "credits": [...],
      "mapping": {
        "defaultTrackMappings": [...],
        "mappedTrackCount": 0,
        "localTrackCount": 10,
        "sourceTrackCount": 12
      }
    },
    "album": {
      "title": "Local Album Title",
      "discogsTitle": "Discogs Album Title"
    },
    "mapping": {
      "defaultTrackMappings": [...],
      "mappedTrackCount": 0,
      "localTrackCount": 10,
      "sourceTrackCount": 12
    },
    "credits": [...]
  }
}
```

## DiscogsService Class

The `DiscogsService` class provides methods to interact with the Discogs API:

### Methods

#### `getRelease(releaseId)`

Fetch release details by ID.

```javascript
const discogs = require('./services/discogsService');
const service = new discogs();
const release = await service.getRelease(123456);
```

#### `searchReleases(params)`

Search for releases by title and artist.

```javascript
const releases = await service.searchReleases({ release_title: 'Album Title', artist: 'Artist Name', per_page: 10 });
```

#### `getArtist(artistId)`

Fetch artist details by ID.

```javascript
const artist = await service.getArtist(789012);
```

#### `searchArtists(name, limit)`

Search for artists by name.

```javascript
const artists = await service.searchArtists('Artist Name', 10);
```

#### `getLabel(labelId)`

Fetch label details by ID.

```javascript
const label = await service.getLabel(345678);
```

#### `searchLabels(name, limit)`

Search for labels by name.

```javascript
const labels = await service.searchLabels('Label Name', 10);
```

## Usage in Frontend

The frontend provides a modal to preview and apply Discogs imports:

1. Enter a Discogs release URL
2. Click "Import Discogs URL" to fetch metadata
3. Review the track mappings and artist credits
4. Click "Apply" to update the album and tracks

The preview proposes a work for each standalone Discogs track as well as for indexed
works. You can choose an existing work, create one, or opt out before applying.
Only mapped tracks are linked; the single-album-work option still overrides these choices.
Work-specific performer credits are combined with shared album performers, excluding
performers credited only on other works. Individual track-specific performer credits
still take precedence over album-wide performers on that track. Album-level composers
and other non-performance credits remain.
Existing track assignments are not deleted when importing again.
If the release has no composer credit, the preview matches performers to known
composers and prefers a matching composer already associated with the album.
Ambiguous matches are not selected automatically. You can choose any listed
performer as composer or disable the suggestion. Explicit composer credits and
manually selected existing works retain their composers. Publisher imports use
the same selection behavior.

The album's **Reset to Plex** button clears local album and track credits, work
links, stored artwork, identification data, and manual metadata overrides, then
restores metadata from the current Plex album and tracks. It does not delete shared
works or artists, change Plex, or undo merges. The album and its track membership
must match Plex; otherwise the reset makes no changes. Plex's current
metadata may differ from the state before an earlier import.

## Rate Limiting

The Discogs API enforces rate limiting:
- Authenticated requests: 60 requests per minute
- Unauthenticated requests: 25 requests per minute

The service spaces requests and retries rate-limited responses with exponential backoff.

## Error Handling

The service includes retry logic for transient errors:
- 429 (Rate Limited): Wait and retry with exponential backoff
- Network errors and server errors: Retry up to 3 times with exponential backoff
- Authentication and other client errors: Report immediately

## Configuration

Discogs database search requires authentication. Generate a personal access token at
https://www.discogs.com/settings/developers, enter it in Media Settings under
**Discogs Personal Access Token**, and save. Changes take effect on the next request.
The saved token takes precedence over the optional `DISCOGS_TOKEN` server environment
variable. Clearing the setting falls back to that variable, if configured. For Docker
Compose, the fallback variable can be set in the Compose `.env` file or shell
environment; recreate the container after changing it. Keep the token private and do
not commit it. Release URL imports can still work without a token.

Existing databases need the `discogsToken` Settings column before using this version.
Back up the database and apply the included migration (or the deployment's normal
schema update) and regenerate the Prisma client. Docker's standard entrypoint
updates the schema during startup.

## Notes

- The Discogs API requires a unique User-Agent header for all requests
- The service accepts both direct responses and `{ data: {...} }` release responses
- Track mappings are automatically generated based on track order
- Artist credits are grouped and can be selectively included/excluded
