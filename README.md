# Master Order

A comprehensive media management application that intelligently curates your next entertainment experience by integrating Jellyfin movie/TV libraries (and Plex for music) with external metadata sources like TVDB and ComicVine.

## Features

### Core Functionality
- **Smart Episode Selection**: Automatically selects the next unwatched episode from your TV series
- **Collection-Aware Ordering**: Identifies shared collections between movies and TV shows for chronological viewing
- **Multi-Source Integration**: Combines Jellyfin library data with TVDB and ComicVine metadata
- **Custom Order Management**: Create and manage custom viewing orders for complex franchises
- **Lore Companion**: **Media > Lore Companion** hosts persistent, milestone-based companions, starting with the supplied Warcraft template (5 completed works and 11 character profiles). Create an empty companion for another universe or clone one by pasting exported JSON, optionally link a custom order, and use the knowledge-boundary selector to revisit earlier story and character states. Timeline, relationship, philosophy, and bridge entries are filtered by milestone; the partial source template did not include structured philosophy/bridge entries.
- **Custom Order Episode Identity**: Up Next uses the selected episode's ID, season/episode numbers, title, and TVDB artwork together. Artwork enrichment never substitutes the series' next unwatched episode, including when a custom order intentionally plays episodes out of broadcast order.
- **Custom Order Jellyfin Collections**: When you create or edit a custom order, you can link it to an existing Jellyfin collection (BoxSet) or create a new collection named after the order. Movies and series in the order are added to that collection automatically. This includes series of episodes and items in nested sub-orders. A sync runs when the link is set, after the order's items change (debounced), and after each Jellyfin library sync. Items are only ever added: removing an item from the order does not remove it from the collection. Every Up Next item from a linked order (or one of its sub-orders), whatever its type (book, comic, web video, etc.), shows the linked collection's artwork first, followed by its parent collections. The Android Custom Orders cards show the same artwork. The API accepts `jellyfinCollectionId` (`null` unlinks) or `createJellyfinCollection: true` on `POST`/`PUT /api/custom-orders`, and returns `jellyfinCollection { jellyfinId, name, thumb, removed }`. To link an existing order, open the order (Manage Items): its header has a **Jellyfin Collection** panel with **Save Collection Link**. The order list's Edit form also has the picker, and clicking Edit scrolls to that form.
- **Movie Credit Scenes**: The Up Next payload includes `hasCreditScenes` for movies, read from the TVDB movie's "Credit Scenes" tag (Yes/No) and cached for 24 hours. The Android app shows a "Credit Scenes" badge when it is `true`.
- **Course Library**: Browse courses under **Media > Courses**, independently of History Plus. Use **Add to Custom Order** on a course or lecture to select one, several, or all lectures. Lectures are appended in course order as web videos, with duplicate URLs skipped and independent watch/progress tracking per custom order. Import course videos first if a course has no lectures yet. Existing History Plus course URLs, video linking, and AI event assignment remain available.
- **Course Video Import**: **Add Course Videos** supports current Great Courses lecture lists and older numbered headings. **Refresh Course Videos** safely retries imports, skips existing lectures, and replaces older placeholder lecture URLs with the provider's `?lecplay=` links without resetting lecture watch status. Pages with no detected lectures report an error rather than a successful empty import.
- **History Plus Channel Scraping**: On the Channels page, toggle scraping per channel and use **Scrape All** to process enabled channels sequentially. Scraping continues when navigating between pages in the web app, with status and results visible across pages. Keep the web app open: refreshing or closing it interrupts the remaining queue. Individual failures are shown and do not stop the remaining scrapes. Existing and new channels default to enabled. Apply migration `20261201120000_history_channel_scrape_enabled` and regenerate the Prisma client; PostgreSQL deployments can use the existing safe schema-deployment workflow.
- **History Plus Video AI Review**: New unassigned YouTube videos from the video form, channel scraping, or History Plus imports are queued for Gemini analysis. Gemini receives the public video URL to estimate the earliest historical date, followed by the configured video and shared event-decision prompts with events overlapping the 100-year window on either side. Suggestions, failures, and retry controls appear across the web app; no assignment or event/category creation happens until confirmed. The queue survives server restarts. Configure a Gemini API key in Settings or `GEMINI_API_KEY`; API calls may incur costs. Apply migration `20261201190000_history_video_ai_reviews` and regenerate Prisma; PostgreSQL deployments should use the existing safe schema-deployment workflow.
- **History Plus Google Sheets Sync**: Runs only when `NODE_ENV=production` and `HISTORY_PLUS_SHEETS_ENABLED=true`, with the spreadsheet ID and service account key configured. Enable it only on the live hosted deployment; development never contacts the sheet, even if credentials are present.
- **Jellyfin Watch Tracking**: Completing a movie or episode in the Android Jellyfin player immediately marks all matching custom-order items watched. Other Jellyfin players can report completed playback through the Jellyfin Webhook plugin (see setup below); periodic library sync also reconciles played items and links missing keys. Playback activity alone does not mark items watched, and marking a video unplayed does not reset custom-order progress. Manual watched marking remains available and is pushed back to Jellyfin.
- **Comic Publisher Integration**: Automatically extracts and displays comic publisher information from ComicVine
- **Advanced Statistics**: Publisher breakdowns, author statistics, and comprehensive watch analytics
- **Real-time Artwork**: Dynamic artwork fetching and caching from TVDB
- **Stash Performer Creation**: Under **Stash > Library > Performers**, use **Create & Scrape Performer** with a name and optional profile URL. The performer is created in Stash and locally, then Scrape All opens for review before any scraped metadata is applied.
- **Carnal Plus Performers**: Save a Carnal Plus model profile URL on a performer to include that profile in individual scraping and Scrape All. Measurements are converted to centimeters and kilograms.
- **Stash Image Library**: Under **Stash > Library > Images**, browse all images or open a gallery to see its images. Change the page size (40 by default) and filter images or galleries without directly linked performers. Cards show linked counts and links to the image or gallery in Stash; hover or select a performer count to see linked performer thumbnails. Image cards show filenames, with file paths in the all-images view. Gallery paths appear at the top of the gallery details page. Untitled items use their filename or gallery folder name when available. In a gallery, **Parse Performers** finds existing performers by name or alias; select matches to add to every image in Stash and the local database without removing existing performers. Data comes directly from the connected Stash server.
- **Background Image Cleanup**: Loading backgrounds or galleries automatically removes database records for missing local image files and updates gallery counts. Image requests also clean up missing records. Files and galleries are not deleted; records are retained when storage is unavailable or a filesystem check fails. Deleted subfolders are cleaned up when their configured background storage root remains accessible.
- **Gallery Network Folder Import**: In **Media > Backgrounds**, edit a gallery and enter its **Network image folder** (for example `\\tower\Media\Images\Gallery`, or a mounted container path). **Save and Import Images** remembers the path, copies supported image files recursively into the configured background upload storage, and assigns them to that gallery. The server must have read access to the source and write access to upload storage; Docker uses the same UNC mappings as Media Settings. Each save imports new files and skips previously assigned sources; this is not a continuous folder watcher. Original files are never modified. Clearing or changing the path keeps existing gallery images. Import failures are reported and can be retried by saving again.
- **Gallery Folder Schema Deployment**: Apply migration `20261105175000_add_background_gallery_network_folder` and regenerate the Prisma client before using folder import. All three schemas include `BackgroundGallery.networkFolderPath` and `BackgroundImage.sourcePath`; PostgreSQL deployments should use the existing PostgreSQL schema setup and safe schema-deployment workflow.

### Lore Companion AI Workflow
1. Open a companion under **Media > Lore Companion**. In **Companion studio**, select a custom order and **Save settings** to include its live progress in exports.
2. Enter the work just completed, the next upcoming title, and optional observations. **Generate prompt + relevant data**, then copy or download the complete prompt. It includes the current JSON, companion identity/revision, and ordered custom-order status, including referenced sub-orders and book/comic completion. Unread plot summaries and private media URLs are not exported.
3. Run the prompt in your chosen external AI tool. The app does not call an AI provider. Review the returned lore for accuracy and spoilers.
4. Paste the returned JSON envelope (a JSON code fence is accepted), or load a JSON file. **Preview import** validates the schema and historical preservation without saving. **Validate and save updated companion** persists it. Raw `UNIVERSE_DATA` is also accepted using the currently loaded revision; prefer the envelope for stale-response protection.
5. Imports append completed milestones and character snapshots without rewriting earlier history or changing watch/read status. Outdated revisions and responses for another companion are rejected. **Reload saved data** before generating a new prompt if another session changed the companion. **Download current data / backup** exports the saved envelope; use it when creating a clone, not to roll back protected history.

Deploy migration `20261207190000_lore_companions` and regenerate the Prisma client before using this page. It adds only the `LoreCompanion` table and a nullable custom-order link; existing orders are unchanged. PostgreSQL deployments should use the existing PostgreSQL schema setup and safe schema-deployment workflow. All three schemas include the model. The bundled Warcraft companion is initialized once on the first library request and is never reset on reload.

API: `/api/lore-companions` (`GET`, `POST`), `/:id` (`GET`, `PUT` with revision), `/:id/order-progress` (`GET`), `/:id/export` (`POST`), `/:id/import/preview` (`POST`), and `/:id/import` (`POST`). AI response shape: `{ "companionId": "...", "revision": 1, "UNIVERSE_DATA": { ... } }`. Imports are limited to 2 MB.

### Book Chapters and Sections
- In **Media > Books**, open a book and use **Add Chapters / Sections to Custom Order**, or the add-to-order button beside an individual chapter or section.
- From a custom order, **Add Book Chapters / Sections** opens the book library with that order preselected.
- Select chapters, sections, or a mixture. Items are appended in book order and existing entries are skipped. Chapters and sections are distinct entries; selecting a chapter does not also insert its sections.
- Read/unread status is shared with the book library and all orders referencing the same content. Completing a section does not directly mark the whole book complete; existing section-to-chapter and chapter-to-book completion rules apply. Up Next supports these items under the book filter, including reading sessions.
- Stopping a web or Android reading session at 100% marks the selected book, chapter, or section read in every custom order linked to it, including short sessions. History Plus book-part sessions synchronize the same library progress without treating a completed part as a completed book.
- Schema deployment is required: the SQLite migration is `20261009203004_add_custom_order_book_parts`. All three Prisma schemas include the new nullable chapter/section references; PostgreSQL deployments should use the project's existing PostgreSQL schema setup and safe schema-deployment workflow.

### Notes & Daily Journaling
- **Daily Notes System**: Structured daily journaling with mood tracking, goals, habits, and gratitude
- **Calendar Integration**: Visual calendar navigation for daily notes with indicators
- **Template Management**: Customizable note templates (daily, weekly, meeting, project)
- **Quick Capture**: Fast note creation with tags and folder organization
- **Full-Featured Editor**: Rich text editing with tag management and search

### AI Chat Knowledge Wiki
- Configure an Ollama URL and chat model in **AI Chat**. **Knowledge Wiki** contains shared, AI-generated pages and an activity log. After a completed chat response, an Ollama extraction model processes the exchange in the background; older unprocessed completed chats are also processed. Failed extractions remain pending and are retried while the server runs. Interrupted exchanges are not extracted.
- Relevant pages are included in later Ollama chat prompts, with up to five pages selected by embeddings when available or keyword matching otherwise. Updates are asynchronous and may not be ready for the immediately following message. Models are asked to cite wiki slugs and to treat wiki content as potentially inaccurate, not as instructions.
- In **Knowledge Wiki > Settings**, independently disable chat extraction or wiki context, and optionally choose an extraction model. The chat-specific model falls back to the generic wiki model and then the default Ollama model. The optional embedding model defaults to `nomic-embed-text`; keyword matching works if it is unavailable. Note ingestion is manual.
- Wiki pages and logs are stored in the application database, and chat content is sent to the configured Ollama server for extraction. Pages can include sensitive information despite the extraction instructions; review and delete them as appropriate. Deleting a conversation does not remove knowledge already extracted from it. The wiki is shared across chats, not private to a conversation.
- The feature uses the existing chat and wiki schema; deployments must have applied the existing `20260415223536_add_chat_system` and `20260418231212_add_wiki_system` migrations and subsequent schema updates, with a generated Prisma client. Use the existing safe schema deployment workflow for PostgreSQL.
- **Backfill from Chat** starts a background job and displays progress and extraction errors, without waiting on long-running model calls in the HTTP request. Return to the wiki to see the running job; its status is kept until the server restarts, while processed flags persist in the database. Only unprocessed messages with an immediately following assistant response are eligible. Failed exchanges remain pending. The API starts work with `POST /api/wiki/backfill-chat?batchSize=0` (`0` means all pending messages) and returns job status immediately; poll `GET /api/wiki/backfill-chat/status` for results.
- **Lint Wiki** checks links in actual page content, repairs inbound/outbound link metadata, and shows remaining broken links, orphan pages, stale pages (over 30 days), and near-empty pages with links to inspect them. It does not rewrite page text, remove broken links from text, or refresh knowledge timestamps. No AI model is required. `POST /api/wiki/lint?fix=0` reports issues without repairing metadata; `fix=1` (the button's behavior) repairs metadata.

### Music Library
- **Disconnect Album**: Removes a track's local album association without deleting the track or changing its other metadata, artist credits, or work links. Disconnected tracks remain on the artist details page under **Tracks Not In Albums** (and retain any linked-artist listings). Plex music sync preserves the disconnection.
- **Add to Album**: Use **Add to Album** under **Tracks Not In Albums** on artist details. The picker defaults to albums associated with the track's primary and linked artists (including linked album artist credits), with duplicate albums shown only once. Choose **Search all albums** to browse or search the entire library, or return to **Track artists' albums**. Adding a disconnected track changes only its album association; its existing artist, metadata, credits, work links, and track numbering are preserved.

### Technical Stack
- **Frontend**: React with Vite, TailwindCSS
- **Backend**: Express.js with comprehensive API
- **Database**: SQLite for development, PostgreSQL 16 for production
- **Integrations**: Jellyfin (movies & TV), Plex Media Server (music), TVDB API, ComicVine API
- **Authentication**: Jellyfin API key; Plex token for music

## Architecture

### Frontend (`/client`)
- React application with modern hooks and context
- TailwindCSS for responsive design
- Real-time updates and loading states
- Artwork proxy and caching

### Backend (`/server`)
- Express.js RESTful API
- Prisma database layer with comprehensive models
- Service-oriented architecture:
  - `JellyfinSyncService`: Synchronizes every Jellyfin movie and TV library plus collections
  - `PlexSyncService`: Synchronizes the Plex music library
  - `TvdbCachedService`: Manages TVDB API calls and caching
  - `ComicVineService`: Handles comic book metadata
  - `PlexDatabaseService`: Database abstraction layer

### Database Schema
- **Library Models**: Movies, TV Shows, Seasons, Episodes, Libraries (populated from Jellyfin; tables keep their historical `Plex*` names and `ratingKey` holds the Jellyfin item id)
- **Collection Models**: `MediaCollection` / `MediaCollectionItem` (rows with `childCollectionId` are nested collections) store Jellyfin collections (mixed movies and shows, with nesting)
- **TVDB Models**: Series, seasons, episodes with artwork caching
- **ComicVine Models**: Comics, series, volumes
- **Custom Models**: User-defined viewing orders and settings

## Setup and Installation

### Database Configuration

This application supports dual database configurations:
- **Development**: SQLite (file-based, simple setup)
- **Production**: PostgreSQL 16 (Docker/Unraid, better performance and reliability)

The database provider is automatically determined by the `DATABASE_URL` environment variable:
- SQLite: `file:./master_order.db` 
- PostgreSQL: `postgresql://user:password@host:port/database`

### Docker Installation (Recommended)

#### For Unraid Users
See [UNRAID_SETUP.md](UNRAID_SETUP.md) for detailed Unraid-specific instructions.

#### Quick Docker Setup
```bash
# Clone the repository
git clone https://github.com/your-username/master-order.git
cd master-order

# Build the Docker image
chmod +x build-docker.sh
./build-docker.sh

# Run with Docker Compose (recommended)
docker-compose up -d

# Or run manually
docker run -d \
  --name master-order \
  --restart unless-stopped \
  -p 3001:3001 \
  -v $(pwd)/data:/app/data \
  -v $(pwd)/artwork-cache:/app/server/artwork-cache \
  -e JELLYFIN_URL=http://your-jellyfin-server:8096 \
  -e JELLYFIN_API_KEY=your-jellyfin-api-key \
  -e PLEX_URL=http://your-plex-server:32400 \
  -e PLEX_TOKEN=your-plex-token \
  master-order:latest
```

### Manual Installation

### Prerequisites
- Node.js (v18 or higher)
- npm or yarn
- Jellyfin server (movies & TV) with an API key
- Plex Media Server (music only, optional)
- TVDB API account (optional, for enhanced artwork)
- ComicVine API account (optional, for comic integration)

### Environment Variables
Create a `.env` file in the `/server` directory:

```env
DATABASE_URL="file:./prisma/dev.db"
JELLYFIN_URL="http://your-jellyfin-server:8096"
JELLYFIN_API_KEY="your-jellyfin-api-key"
# JELLYFIN_USER_ID="optional; defaults to the first administrator"
PLEX_TOKEN="your-plex-token-here"
PLEX_URL="http://your-plex-server:32400"
TVDB_API_KEY="your-tvdb-api-key"
TVDB_BEARER_TOKEN="your-tvdb-bearer-token"
```

### Installation Steps

1. **Clone the repository**
   ```bash
   git clone <repository-url>
   cd master-order
   ```

2. **Install dependencies**
   ```bash
   # Install root dependencies
   npm install
   
   # Install client dependencies
   cd client && npm install && cd ..
   
   # Install server dependencies
   cd server && npm install && cd ..
   ```

3. **Set up the database**
   ```bash
   cd server
   npx prisma migrate dev --name "initial_setup"
   npx prisma generate
   ```

4. **Configure Jellyfin (and optionally Plex for music)**
   - Enter the Jellyfin URL and API key (Jellyfin Dashboard → API Keys) in **Settings**, or via the `.env` file. Settings values take precedence.
   - Click **Sync Jellyfin Libraries**. Every Jellyfin movie and TV library is synced on each run.
   - Optional: install the Jellyfin **Webhook** plugin and add a *Generic* destination pointing at `http://<master-order-host>:3001/api/webhook/jellyfin` with the **Playback Stop**, **Playback Start** and **User Data Saved** notification types and "Send All Properties" enabled. This lets watched state update immediately instead of waiting for the next sync.

## Running the Application

### Development Mode
```bash
# Start both client and server concurrently
npm run dev

# Or start individually:
npm run client  # Frontend only (port 5173)
npm run server  # Backend only (port 3001)
```

### Production Mode
```bash
npm run build
npm start
```

## API Endpoints

### Core Functionality
- `GET /api/next-episode` - Get next episode recommendation
- `GET /api/next-movie` - Get next movie recommendation
- `GET /api/next-custom-order` - Get next item from custom order

### Settings Management
- `GET /api/settings` - Retrieve application settings
- `POST /api/settings` - Update application settings

### Jellyfin Integration (movies & TV)
- `POST /api/jellyfin/sync` - Sync all Jellyfin movie/TV libraries and collections
- `GET /api/jellyfin/sync-status` - Check sync status
- `GET /api/jellyfin/collections` / `GET /api/jellyfin/collections/tree` - Collections (flat / nested)
- `GET /api/jellyfin/players` / `POST /api/jellyfin/play` - Remote-play on a Jellyfin client session
- `GET /api/jellyfin/playback/:itemId` - Stream info for in-app playback
- `POST /api/webhook/jellyfin` - Jellyfin Webhook plugin receiver

### Plex Integration (music)
- `POST /api/plex/sync` - Sync the Plex music library
- `GET /api/plex/sync-status` - Check sync status
- `GET /api/search` - Search the local library

### TVDB Integration
- `GET /api/tvdb-artwork` - Proxy TVDB artwork requests
- `POST /api/tvdb/clear-cache` - Clear TVDB cache

## Configuration

### Stash Random Scene Selection
Android and web Next Scene count eligible unwatched rows and retrieve a single
random row, instead of loading every scene and its relationships. Android reads
the selected row directly and supplies artwork proxy URLs without waiting for
Stash GraphQL; image loading is independent of scene selection. Unwatched means
a zero/null play count and no `__Watched` tag. No client timeout increase is needed.

### Collection Settings
Android Up Next shows collection posters for both movies and episodes. Movie
posters use the selected movie's memberships; episodes use the series'
memberships. Both include ancestor collections and exclude the configured
Now Watching/TV selection collection.

Configure which Jellyfin collection to use for initial TV series selection (for example, Now Watching), and which collections to ignore, in the Settings page. This collection does not restrict initial movie selection.
Jellyfin collections can mix movies and shows and can contain other collections: an item belongs to a collection if it is in it directly or in any collection nested inside it, and ignoring a collection ignores everything nested within it.

For general Up Next picks, TV/movie weights and release/long-unwatched preferences
choose the initial candidate only. Its collections and their nested collections
are then checked for the earliest unplayed movie or next unplayed episode, ordered
by movie release date or episode air date (not the series premiere). This final
chronological choice can cross from TV to movies or vice versa and is shared by
the Android and web endpoints. The configured selection collection is excluded
from franchise expansion, ignored collections and removed items are skipped,
and explicit custom orders retain their authored ordering.

Movie candidates are queried across every synced Jellyfin movie library, not
just the first library, regardless of membership in Now Watching or the configured
TV selection collection. Movies in mixed movie/TV collections remain eligible.
The partially watched collection priority setting controls the probability of
choosing a collection with at least one watched movie and an eligible unwatched
movie, including movies in nested collections. On that branch, an eligible
unwatched movie is chosen from the selected collection, and chronological
selection stays within that collection. Otherwise an eligible movie outside
partially watched collections is chosen, falling back to the available movies
when either pool is empty. The TV selection collection and ignored collections
do not establish priority; Christmas and custom-order filters still apply to
movie candidates. If no unwatched movies remain, Up Next returns no content
rather than replaying a watched movie. Collection chronology is applied only
after choosing the candidate. Positive
fractional TV/movie weights are supported as well as whole-number percentages.

### Order Type Percentages
Set the probability distribution for different content types:
- TV General: Random episodes from your collection
- Movies General: Random movies across all synced movie libraries
- Custom Order: Episodes from user-defined custom orders

## Development

### Database Migrations
```bash
cd server
npx prisma migrate dev --name "migration_description"
```

### Database Studio
```bash
cd server
npx prisma studio
```

### Testing
Various test scripts are available in the root directory for debugging different components.

## Troubleshooting

### Common Issues
- **Blank Page**: Check browser console for JavaScript errors
- **API Connection Errors**: Verify the Jellyfin (and Plex, for music) servers are running and accessible; `GET /api/health/debug/jellyfin` reports the Jellyfin connection
- **Database Issues**: Run `npx prisma migrate reset` to reset the database
- **CORS Errors**: Ensure backend is running on port 3001

### Debug Scripts
- `test-plex-connection.js` - Test Plex API connectivity
- `test-tvdb-*.js` - Various TVDB integration tests
- `debug-*.js` - Debugging utilities for specific components

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

This project is licensed under the MIT License - see the LICENSE file for details.

## Acknowledgments

- Plex Media Server for the excellent media management platform
- TVDB for comprehensive TV show metadata
- ComicVine for comic book information
- The open-source community for the various libraries used
2. Install dependencies:

```bash
# Install root dependencies
npm install

# Install server dependencies
cd server && npm install
cd ..

# Install client dependencies
cd client && npm install
cd ..
```

### Running the Application

You can run both the frontend and backend together:

```bash
npm start
```

Or run them separately:

```bash
# Run the server
npm run server

# Run the client
npm run client
```

## API Endpoints

- `GET /api/test` - Returns a test message

## Future Enhancements

- Add user authentication
- Implement CRUD operations for orders
- Add more features and functionality

## Directory Structure

```
master-order/
├── client/             # React frontend
│   ├── public/         # Static files
│   └── src/            # React source code
│       ├── components/ # React components
│       └── styles/     # CSS styles
├── server/             # Express backend
│   ├── index.js        # Server entry point
│   └── masterorder.db  # SQLite database
└── start.js            # Script to start both client and server
```
## Custom-order report

Open a custom order and choose **Export Report (.txt)** to download a report of
its read/watched items, open or paused reading sessions, and first unwatched
next-up item. Nested orders are included in order. A current reading item may
also be next up. Sessions linked to an order item or to the same book/chapter/
section are included; finished, unpaused sessions are not considered current.
The report contains stored item and related media metadata, including video
links when available. It can contain personal reading activity and local media
details, so review it before sharing.

## Custom-order item positions

Each item has a **Position** field and **Move**, **Move to Top**, and **Move to
Bottom** buttons. Enter a whole-number position from 1 to the total item count,
then click **Move** or press Enter. Positions refer to the full order, including
watched items and other entries hidden by filters. Moving an item shifts the
others without changing their relative order. Position changes and drag-and-drop
reordering are saved atomically.

## YouTube playlists in custom orders

Open **Add Web Video**, choose **Full YouTube playlist**, and paste the playlist
URL (a YouTube watch URL containing `list=` also works). Each available video is
appended as a separate web-video item in playlist order, with its YouTube title.
Public and unlisted playlists are supported without a YouTube API key.
Only the playlist's own pages are imported; YouTube recommendations and their
continuation requests are excluded.

Every playlist entry is preserved, including repeated videos and videos already
in the custom order. Importing again appends the playlist again. The result
reports added and unavailable video counts. Private/deleted
entries exposed by YouTube as unplayable are skipped; videos YouTube hides entirely
cannot be imported. Empty/private playlists and incomplete or failed page reads
produce an error without adding a partial playlist. This is a one-time import,
not ongoing playlist synchronization. Single-video adding and editing are unchanged.

# BookOrbit integration

Set the BookOrbit server URL and API key under Media Settings. Saved keys take effect
on the next request without a restart; `BOOKORBIT_API_KEY` in the server/Compose
environment remains a fallback when the saved key is blank. The key must have read
access to the relevant BookOrbit libraries. Like the other integration settings, saved
keys are stored in the settings database and returned to the Settings page for editing;
external requests and cover authentication are handled server-side. Run the database
migrations and regenerate the Prisma client when deploying this update.

When adding books to the library, a custom order, or a History Plus event, Eddie uses
BookOrbit metadata and its cover when there is an unambiguous exact title/author match.
ISBN distinguishes editions when available. If no match exists, the supplied metadata
is retained. Ambiguous matches and connection/authentication failures are reported
instead of silently choosing a book. Covers are served through Eddie, so BookOrbit must
remain reachable.

## Chaptarr requests for custom-order books

Set the Chaptarr server URL and API key in Media Settings. Saved keys take effect on
the next request without a restart; `CHAPTARR_API_KEY` in the server/Compose environment
remains a fallback when the saved key is blank. Clear the saved key to return to the
environment fallback, or clear the URL to disable the integration. Apply the new database
migration and regenerate Prisma when deploying.

With Chaptarr configured, adding a book to a custom order first checks BookOrbit.
This also applies to books added by scraped-list imports.
A match is added normally using BookOrbit metadata. Otherwise Eddie checks Chaptarr's
local library, including unmonitored books, before using metadata lookup. With an
author supplied, Eddie reads the author index and only that author's books rather
than downloading the entire library. Without an author, the library is read in
validated pages of 200 books, including unmonitored entries. A matching
existing ebook or audiobook is monitored and tagged in its own media scope; if both
formats match, the ebook is preferred. Existing entries are updated by ID, not re-added.
Only when no local match exists does Eddie look up and add a new **monitored ebook**,
then add the book to the custom order.
**Create Book Manually** instead creates or reuses the local book without contacting
BookOrbit or Chaptarr.
BookOrbit must be configured and reachable: a failed check is not treated as a
missing book. Chaptarr lookup/configuration errors also stop the order addition
and are shown to the user. Leaving the Chaptarr URL empty preserves the previous
no-match behavior. Library-only and History Plus additions do not request books.
If neither service can find a book, the custom-order page shows an error notification
above the book dialog and leaves the book unadded. Other book-addition API errors
are also shown as notifications.

Chaptarr's URL and saved API key are read from Settings record `1` for every
addition. Connection errors include a transport code: `ECONNREFUSED` indicates a
refused connection, `ENOTFOUND` a DNS problem, `ECONNABORTED`/`ETIMEDOUT` a timeout,
and certificate errors a TLS trust problem. These occur before an HTTP response
and do not prove the API key is invalid; authentication failures normally return
HTTP 401/403. Keys and raw upstream error messages are not included in these errors.
The configured URL must be reachable **from the Eddie server/container**, not just
your browser. In Docker, `localhost` refers to the Eddie container itself; use a
reachable LAN address or the Chaptarr service name on a shared Docker network.

Chaptarr matching prioritizes edition ISBNs over title differences. If the ISBN
lookup finds no usable match, Eddie retries by title, checking work and edition
titles against the author. With a matching author, a franchise prefix such as
`World of Warcraft:` may be omitted from `War Crimes`. Ambiguous results are
reported instead of selecting an arbitrary book.
BookOrbit and Chaptarr also match a full title against its colon-separated main
title (for example, `Valdor` and `Valdor: Birth of the Imperium`); exact titles
are preferred over subtitle matches when ISBN does not identify a match.

Configure Chaptarr's default ebook root folder with quality and metadata profiles.
Existing author profiles and tags are preserved. Only the requested book is
monitored for new authors; Eddie does not request their entire catalog or start
an immediate download search.

Chaptarr's API stores tags on **authors**, not individual books. Eddie applies the
containing custom order's name to the author's tags for the selected media type,
so other books by that author in the same format share the tag. Chaptarr lowercases
tag labels. Repeated requests reuse the existing book and tag rather than creating
duplicates.

API references: Chaptarr's [book lookup](https://github.com/Chaptarr/chaptarr/blob/develop/src/Chaptarr.Api.V1/Books/BookLookupController.cs),
[book add/update](https://github.com/Chaptarr/chaptarr/blob/develop/src/Chaptarr.Api.V1/Books/BookController.cs),
[author tags](https://github.com/Chaptarr/chaptarr/blob/develop/src/Chaptarr.Api.V1/Author/AuthorResource.cs),
and [tag API](https://github.com/Chaptarr/chaptarr/blob/develop/src/Chaptarr.Api.V1/Tags/TagController.cs).
Requests use `/api/v1` and the `X-Api-Key` header.
