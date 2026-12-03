const { YouTubePlaylists, PLAYLIST_ID } = require('./youtubePlaylists');

const failure = (message, statusCode) => Object.assign(new Error(message), { statusCode });

class CustomOrderYouTubePlaylistService {
  constructor(prisma, youtube = new YouTubePlaylists()) {
    this.prisma = prisma;
    this.youtube = youtube;
  }

  async importPlaylist(orderId, playlistUrl) {
    if (!Number.isSafeInteger(orderId) || orderId <= 0) throw failure('Invalid custom order ID', 400);
    let url;
    try {
      url = new URL(playlistUrl);
    } catch {
      throw failure('Enter a valid YouTube playlist URL', 400);
    }
    const playlistId = url.searchParams.get('list');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        !/(^|\.)youtube\.com$|^youtu\.be$/.test(url.hostname) || !PLAYLIST_ID.test(playlistId || '')) {
      throw failure('Enter a YouTube URL containing a valid playlist ID', 400);
    }
    const order = await this.prisma.customOrder.findUnique({ where: { id: orderId }, select: { id: true } });
    if (!order) throw failure('Custom order not found', 404);

    let videos;
    try {
      videos = await this.youtube.getPlaylistVideos(playlistId);
    } catch (error) {
      throw failure(`Could not read the YouTube playlist: ${error.message}`, 502);
    }
    if (!videos.length) throw failure('The playlist is empty, private, or unavailable', 422);
    const available = videos.filter(video => video.available);
    if (!available.length) throw failure('The playlist contains no available videos', 422);

    return this.prisma.$transaction(async tx => {
      const last = await tx.customOrderItem.findFirst({
        where: { customOrderId: orderId }, orderBy: { sortOrder: 'desc' }, select: { sortOrder: true }
      });
      await tx.customOrderItem.createMany({
        data: available.map((video, index) => ({
          customOrderId: orderId,
          mediaType: 'webvideo',
          title: video.title,
          webTitle: video.title,
          webUrl: video.url,
          sortOrder: (last?.sortOrder || 0) + index + 1
        }))
      });
      return {
        addedCount: available.length,
        unavailableCount: videos.length - available.length
      };
    }, { isolationLevel: 'Serializable', timeout: 30000 });
  }
}

module.exports = CustomOrderYouTubePlaylistService;
