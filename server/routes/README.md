# Eddie Life Management - Route Structure Documentation

## Settings Systems Overview

Eddie Life Management has **TWO DISTINCT** settings systems that serve different purposes:

### 1. 🏠 Eddie Settings (Personal/Dashboard Settings)
- **Routes**: `/api/settings/eddie` (GET, PUT)
- **Legacy Route**: `/api/eddie-settings` → redirects to `/api/settings/eddie`
- **Frontend**: `client/src/modules/eddie/pages/EddieSettings.jsx`
- **Purpose**: Personal preferences and dashboard configuration
- **Settings Include**:
  - Weather API configuration (OpenWeatherMap)
  - Weather location & temperature units
  - Dashboard preferences
  - Personal lifestyle settings
- **Scope**: Eddie's personal dashboard and life management features

### 2. 🎬 Media Settings (System Configuration)
- **Routes**: `/api/settings` (GET, POST)
- **Frontend**: `client/src/modules/media/pages/settings/index.jsx`
- **Purpose**: Media system and infrastructure configuration
- **Settings Include**:
  - Plex server configuration (URL, token, users, players)
  - API keys (ComicVine, TVDB, Komga, Stash)
  - Sync intervals (Plex, Stash)
  - Order type percentages (TV, Movies, Custom orders)
  - Collection filtering (ignored collections)
  - Media player selection
  - Timezone settings
- **Scope**: Media management system configuration

## Route Organization

```
/api/settings/
├── GET    /           # Media system settings (main configuration)
├── POST   /           # Update media system settings
├── GET    /eddie      # Eddie personal settings
└── PUT    /eddie      # Update Eddie personal settings
```

## Implementation Notes

1. **Backend**: Both handled by `server/routes/settings.js`
2. **Database**: Both use the same `settings` table but different field subsets
3. **Frontend**: Completely separate pages and components
4. **Purpose Separation**: 
   - Eddie Settings = Personal/Dashboard
   - Media Settings = System/Infrastructure

## Development Guidelines

- **Eddie Settings**: Focus on personal preferences, weather, dashboard features
- **Media Settings**: Focus on media APIs, sync configuration, technical settings
- **Never mix**: Keep the two settings systems conceptually and functionally separate
- **Route naming**: Always use `/api/settings/eddie` for personal settings
- **Frontend**: Maintain separate components and styling for each settings type

## API Endpoints Quick Reference

### History Plus read APIs

These GET endpoints read stored History Plus data; they do not scrape channels,
call Gemini, or modify assignments.

- `GET /api/history-plus/videos/latest-youtube`
  - Returns `{ "success": true, "data": { ...video } }`.
  - Video fields: `id`, `title`, `url`, `description`, `createdAt` (ISO timestamp),
    `eventId`, and `channelId`.
  - Uses the most recent addition time (`createdAt`), not YouTube publication time;
    equal timestamps are resolved by highest ID. Deleted videos and non-YouTube
    URLs are excluded. Returns HTTP 404 if no YouTube video exists.
- `GET /api/history-plus/events/near-year?year=950`
  - Returns `{ "success": true, "data": [ ...events ] }`, including an empty array
    when nothing matches. Event fields: `id`, `title`, `startDate`, `endDate`,
    `category`, `details`, and `hidden`; results are ordered by ID.
  - Includes every event whose date range overlaps the inclusive window from
    the beginning of 100 years before the supplied year through the end of
    100 years after it. Events spanning the window and hidden events are included.
    An absent end date uses the precision of the start date, not an open-ended range.
  - Accepts integer years from -100000000 through 100000000, excluding zero.
    Negative years represent BCE (for example, `?year=-100`); there is no year zero.
    Missing or invalid years return HTTP 400. Invalid stored event dates surface
    as server errors rather than silently omitting records.

### History Plus AI JSON import API

- `PUT /api/history-plus/videos/youtube/:youtubeId/ai-import`
  - Applies the same JSON accepted by a video's **Preview AI Prompt → Import JSON**
    action: either direct Gemini JSON or an object wrapped as `{ "suggestion": { ... } }`.
  - Send `application/json`, or send pasted text as `text/plain` to use the same repair
    for unescaped quotes in `details`/`description` values. Double quotes in new event
    details are normalized to single quotes, as in the UI.
  - `ASSIGN_TO_EXISTING` requires `existingEventTitle` and assigns the video to the
    single visible event with that exact title.
  - `CREATE_NEW_EVENT` requires `newEventSuggestion.title`, `startDate`, and `category`.
    Missing categories are created using `newEventSuggestion.newCategoryDescription`
    or `newCategorySuggestion.description` when supplied.
  - The 11-character YouTube ID matches the non-deleted video by any supported YouTube
    URL form. As in the UI, the video must be unassigned. Changes are transactional;
    the video is marked AI-assigned, the target event becomes unreviewed, and any
    pending Gemini suggestion for the video is dismissed.
  - Returns `{ "success": true, "data": { action, event, video, categoryCreated, newCategory } }`.
    Invalid input returns 400, unknown videos or events return 404, already-assigned
    videos and ambiguous matches return 409, and `UNCERTAIN` or other actions return 422.

```bash
curl -X PUT http://localhost:3001/api/history-plus/videos/youtube/NVPPRFdGPi0/ai-import \
  -H "Content-Type: application/json" \
  -d '{"action":"ASSIGN_TO_EXISTING","existingEventTitle":"Classic Maya Civilization"}'
```

| Endpoint | Method | Purpose | Frontend Page |
|----------|--------|---------|---------------|
| `/api/settings` | GET | Get media system settings | Media Settings |
| `/api/settings` | POST | Update media system settings | Media Settings |
| `/api/settings/eddie` | GET | Get Eddie personal settings | Eddie Settings |
| `/api/settings/eddie` | PUT | Update Eddie personal settings | Eddie Settings |
| `/api/eddie-settings` | GET/PUT | Legacy redirects to `/api/settings/eddie` | - |
