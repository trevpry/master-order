import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import Button from '../../../shared/components/Button';
import StashVideoPlayer from './stash/components/StashVideoPlayer';
import StashUpNextTab from './stash/components/StashUpNextTab';
import StashLibraryTab from './stash/components/StashLibraryTab';
import StashStatsTab from './stash/components/StashStatsTab';
import StashSlideshowModal from './stash/components/StashSlideshowModal';
import StashContentRenderers from './stash/components/StashContentRenderers';
import StashModals from './stash/components/StashModals';
import MergePerformersModal from '../../../components/stash/MergePerformersModal';
import ImageTagger from './stash/components/ImageTagger';
import StashWikiTab from './stash/components/StashWikiTab';
import { clearImageLibraryParams } from './stash/utils/imageLibraryNavigation';
import { getSceneDisplayTitle, getSceneImageUrl, formatDate, formatDuration, formatTime, isVideoFormatSupported } from '../utils/stashUtils';
import './Stash.css';
import config from '../../../config';

export default function Stash() {
  const [searchParams, setSearchParams] = useSearchParams();
  const pageParam = searchParams.get('page');
  const performerPage = pageParam && /^\d+$/.test(pageParam) && Number.isSafeInteger(Number(pageParam))
    ? Math.max(1, Number(pageParam))
    : 1;
  
  // State Management
  const [connectionStatus, setConnectionStatus] = useState({ 
    configured: false, 
    connected: false, 
    stashUrl: null,
    apiKey: null 
  });
  const [isLoading, setIsLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchStartsWith, setSearchStartsWith] = useState(false);
  const [mainTab, setMainTab] = useState(() => {
    const tab = searchParams.get('tab');
    const requestedMainTab = searchParams.get('mainTab');
    return tab === 'performers' || tab === 'images'
      ? 'library'
      : (['upnext', 'library', 'stats', 'wiki'].includes(requestedMainTab) ? requestedMainTab : null) || localStorage.getItem('stash-main-tab') || 'upnext';
  });
  const [libraryTab, setLibraryTab] = useState(() => ['performers', 'images'].includes(searchParams.get('tab')) ? searchParams.get('tab') : 'overview');
  const [data, setData] = useState({
    scenes: [],
    performers: [],
    studios: [],
    tags: [],
    clips: []
  });
  const [pagination, setPagination] = useState({
    scenes: { page: 1, total: 0, totalPages: 1, hasMore: false, perPage: 20 },
    performers: { page: 1, total: 0, totalPages: 1, hasMore: false, perPage: 20 },
    studios: { page: 1, total: 0, totalPages: 1, hasMore: false, perPage: 20 },
    tags: { page: 1, total: 0, totalPages: 1, hasMore: false, perPage: 20 },
    clips: { page: 1, total: 0, totalPages: 1, hasMore: false, perPage: 20 }
  });
  const [sortBy, setSortBy] = useState('date');
  const [sortDirection, setSortDirection] = useState('DESC');
  const [watchStatusFilter, setWatchStatusFilter] = useState('all');
  const [tagFilter, setTagFilter] = useState([]);
  const [clipTags, setClipTags] = useState([]);
  const [syncStatus, setSyncStatus] = useState({
    isRunning: false,
    lastSync: null,
    message: ''
  });
  
  // Current page tracking for each tab
  const [currentPage, setCurrentPage] = useState({
    scenes: 1,
    performers: 1,
    studios: 1,
    tags: 1,
    clips: 1
  });
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const libraryTabRef = useRef(libraryTab);
  libraryTabRef.current = libraryTab;
  const performerRequestRef = useRef(0);
  const performerFiltersRef = useRef(null);

  // Video Player State
  const [videoPlayer, setVideoPlayer] = useState({
    isOpen: false,
    clip: null,
    scene: null,
    playbackInfo: null
  });
  const [videoPlayerFullscreen, setVideoPlayerFullscreen] = useState(false);
  const [videoPlayerControlsVisible, setVideoPlayerControlsVisible] = useState(true);
  const [videoPlayerControlsTimeout, setVideoPlayerControlsTimeout] = useState(null);
  const [autoSkipRetries, setAutoSkipRetries] = useState(0);

  // Slideshow State
  const [slideshow, setSlideshow] = useState({
    isActive: false,
    isLoading: false,
    isFullscreen: false,
    isPaused: false,
    showSettings: false,
    includeGalleries: true,
    includeStandalone: true,
    images: [],
    currentIndex: 0,
    autoAdvance: true,
    interval: 3000
  });

  // Modal State
  const [selectedScene, setSelectedScene] = useState(null);
  const [selectedPerformer, setSelectedPerformer] = useState(null);
  const [deleteSceneId, setDeleteSceneId] = useState(null);

  // Performer Merge State
  const [performerSelectionMode, setPerformerSelectionMode] = useState(false);
  const [selectedPerformers, setSelectedPerformers] = useState(new Set());
  const [showMergeModal, setShowMergeModal] = useState(false);

  // Mixed Mode State
  const [mixedMode, setMixedMode] = useState(false);

  // Image Tagging State
  const [showImageTagger, setShowImageTagger] = useState(false);

  // Up Next State
  const [upNextData, setUpNextData] = useState(null);
  const [upNextScene, setUpNextScene] = useState(null);
  const [stats, setStats] = useState({ loading: false, error: null });

  // Handle performer selection toggle
  const handleTogglePerformerSelection = useCallback((performerId) => {
    setSelectedPerformers(prev => {
      const newSelection = new Set(prev);
      if (newSelection.has(performerId)) {
        newSelection.delete(performerId);
      } else {
        newSelection.add(performerId);
      }
      return newSelection;
    });
  }, []);

  const handleLibraryTabChange = useCallback((tab) => {
    if (tab === 'images' && searchParams.get('tab') === 'images') return;
    setLibraryTab(tab);
    const wasImages = searchParams.get('tab') === 'images';
    const newParams = wasImages ? clearImageLibraryParams(searchParams) : new URLSearchParams(searchParams);
    newParams.delete('mainTab');
    if (tab === 'images') {
      newParams.delete('page');
      newParams.set('tab', 'images');
      setSearchParams(newParams);
      return;
    }
    if (tab === 'performers') {
      newParams.set('tab', 'performers');
      newParams.set('page', currentPage.performers.toString());
      setSearchParams(newParams, { replace: !wasImages });
    } else if (wasImages || searchParams.get('tab') === 'performers') {
      newParams.delete('tab');
      newParams.delete('page');
      setSearchParams(newParams, { replace: !wasImages });
    }
  }, [searchParams, setSearchParams, currentPage.performers]);

  const handleMainTabChange = useCallback((tab) => {
    if (tab === mainTab) return;
    setMainTab(tab);
    if (searchParams.get('tab') === 'images' && tab !== 'library') {
      const newParams = new URLSearchParams(searchParams);
      newParams.delete('tab');
      newParams.set('mainTab', tab);
      setSearchParams(newParams);
    } else if (tab === 'library' && libraryTab === 'images') {
      const newParams = new URLSearchParams(searchParams);
      newParams.delete('mainTab');
      newParams.set('tab', 'images');
      setSearchParams(newParams);
    } else if (searchParams.has('mainTab')) {
      const newParams = new URLSearchParams(searchParams);
      if (tab === 'library') newParams.delete('mainTab');
      else newParams.set('mainTab', tab);
      setSearchParams(newParams);
    }
  }, [libraryTab, mainTab, searchParams, setSearchParams]);

  // Initialize content renderers
  const contentRenderers = StashContentRenderers({
    data,
    connectionStatus,
    setSelectedScene,
    setSelectedPerformer,
    setDeleteSceneId,
    setVideoPlayer,
    setAutoSkipRetries,
    performerSelectionMode,
    selectedPerformers,
    onTogglePerformerSelection: handleTogglePerformerSelection,
    currentPerformerPage: currentPage.performers
  });

  // API Functions
  const checkConnectionStatus = async () => {
    setIsLoading(true);
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/status`);
      const result = await response.json();
      
      console.log('🔍 Connection check result:', result);
      
      setConnectionStatus({
        configured: result.configured || false,
        connected: result.connected || false,
        stashUrl: result.stashUrl || null,
        apiKey: result.apiKey || null
      });
      
      // Note: Removed automatic loadData('upnext') call
      // Up Next data should not auto-load on connection
    } catch (error) {
      console.error('❌ Error checking connection:', error);
      setConnectionStatus(prev => ({ ...prev, connected: false }));
    } finally {
      setIsLoading(false);
    }
  };

    const loadData = useCallback(async (type, page, overrideTagFilter = null) => {
    if (!connectionStatus.connected) return;
    
    // Use provided page or get current page for the tab type
    const currentPageForType = page || currentPageRef.current[type] || 1;
    const requestId = type === 'performers' ? ++performerRequestRef.current : null;
    
    setIsLoading(true);
    try {
      let endpoint;
      const params = new URLSearchParams({
        page: currentPageForType.toString(),
        limit: '24',
        sort: sortBy,
        direction: sortDirection
      });
      
      // Only add non-empty parameters
      if (searchQuery) {
        params.set('search', searchQuery);
        if (searchStartsWith) {
          params.set('startsWith', 'true');
        }
      }
      if (watchStatusFilter !== 'all') {
        params.set('watched', watchStatusFilter);
      }

      switch (type) {
        case 'upnext':
          endpoint = `/api/stash/clips?${params}`;
          break;
        case 'scenes':
          endpoint = `/api/stash/scenes?${params}`;
          break;
        case 'performers':
          endpoint = `/api/stash/performers?${params}`;
          break;
        case 'studios':
          endpoint = `/api/stash/studios?${params}`;
          break;
        case 'tags':
          endpoint = `/api/stash/tags?${params}`;
          break;
        case 'clips':
          // Map frontend sort field to backend field for clips
          const clipsSortMapping = {
            'date': 'createdAt',
            'title': 'sceneTitle',
            'duration': 'duration',
            'startTime': 'startTime',
            'watchedAt': 'watchedAt',
            'clipIndex': 'clipIndex'
          };
          const clipsSortBy = clipsSortMapping[sortBy] || 'createdAt';
          params.set('sortBy', clipsSortBy); // Backend expects 'sortBy' not 'sort'
          params.set('sortDirection', sortDirection); // Backend expects 'sortDirection' not 'direction'
          params.delete('sort'); // Remove the incorrect 'sort' parameter
          params.delete('direction'); // Remove the incorrect 'direction' parameter
          
          // Add tag filter parameters for clips
          const activeTagFilter = overrideTagFilter !== null ? overrideTagFilter : tagFilter;
          if (activeTagFilter.length > 0) {
            params.append('tags', activeTagFilter.join(','));
            console.log('🏷️ Loading clips with tag filter:', activeTagFilter);
          } else {
            console.log('📋 Loading all clips (no tag filter)');
          }
          endpoint = `/api/stash/clips?${params}`;
          break;
        default:
          endpoint = `/api/stash/scenes?${params}`;
      }

      console.log(`🔍 Loading ${type} data from:`, endpoint);
      const response = await fetch(`${config.apiBaseUrl}${endpoint}`);
      const result = await response.json();
      if (type === 'performers' && requestId !== performerRequestRef.current) return;
      console.log(`📦 Response for ${type}:`, result.data?.length || 0, 'items');

      if (result.success) {
        if (type === 'upnext') {
          // Load both clips and recent scenes for up next
          setData(prev => ({
            ...prev,
            clips: result.data || [],
            scenes: result.scenes || []
          }));
          setPagination(prev => ({
            ...prev,
            clips: {
              total: result.total || 0,
              hasMore: result.hasMore || false
            }
          }));
        } else {
          console.log(`💾 Setting ${type} data:`, result.data?.length || 0, 'items');
          if (type === 'clips' && result.data?.length > 0) {
            console.log('🎬 First clip:', result.data[0]);
          }
          setData(prev => {
            const newData = {
              ...prev,
              [type]: result.data || []
            };
            console.log(`📊 New ${type} state:`, newData[type]?.length || 0, 'items');
            return newData;
          });
          setPagination(prev => ({
            ...prev,
            [type]: {
              page: result.pagination?.page || currentPageForType,
              total: result.pagination?.total || 0,
              totalPages: result.pagination?.totalPages || 1,
              hasMore: (result.pagination?.page || 1) < (result.pagination?.totalPages || 1),
              perPage: result.pagination?.perPage || 24
            }
          }));
          
          // Update current page state
          setCurrentPage(prev => ({
            ...prev,
            [type]: result.pagination?.page || currentPageForType
          }));
        }
      }
    } catch (error) {
      console.error(`❌ Error loading ${type}:`, error);
    } finally {
      if (type !== 'performers' || requestId === performerRequestRef.current) {
        setIsLoading(false);
      }
    }
  }, [connectionStatus.connected, sortBy, sortDirection, searchQuery, searchStartsWith, watchStatusFilter]);

  // Handle merge success (defined after loadData to avoid initialization error)
  const handleMergeSuccess = useCallback((result) => {
    console.log('✅ Merge successful:', result);
    // Reset selection state
    setSelectedPerformers(new Set());
    setPerformerSelectionMode(false);
    setShowMergeModal(false);
    // Reload performers data
    loadData('performers');
  }, [loadData]);

  // Load all library tabs data
  const loadAllLibraryData = useCallback(async () => {
    if (!connectionStatus.connected) return;
    
    console.log('🔄 Pre-loading all library tabs...');
    const libraryTabs = ['scenes', 'performers', 'studios', 'tags', 'clips'];
    
    // Load each tab with simple parameters to avoid dependency loops
    const loadPromises = libraryTabs.map(async (tab) => {
      const performerRequestAtStart = performerRequestRef.current;
      try {
        let endpoint;
        const params = new URLSearchParams({
          page: '1',
          limit: '24',
          sort: 'date',
          direction: 'DESC',
          search: '',
          watched: ''
        });

        switch (tab) {
          case 'scenes':
            endpoint = `/api/stash/scenes?${params}`;
            break;
          case 'performers':
            endpoint = `/api/stash/performers?${params}`;
            break;
          case 'studios':
            endpoint = `/api/stash/studios?${params}`;
            break;
          case 'tags':
            endpoint = `/api/stash/tags?${params}`;
            break;
          case 'clips':
            // Map parameters for clips backend
            params.set('sortBy', 'createdAt'); // Backend expects 'sortBy'
            params.set('sortDirection', 'desc'); // Backend expects 'sortDirection'
            params.delete('sort'); // Remove incorrect parameter
            params.delete('direction'); // Remove incorrect parameter
            if (tagFilter.length > 0) {
              params.append('tags', tagFilter.join(','));
            }
            endpoint = `/api/stash/clips?${params}`;
            break;
          default:
            return;
        }

        const response = await fetch(`${config.apiBaseUrl}${endpoint}`);
        const result = await response.json();

        if (result.success) {
          if (tab === 'performers' &&
              (libraryTabRef.current === 'performers' || performerRequestAtStart !== performerRequestRef.current)) {
            return;
          }
          setData(prev => ({
            ...prev,
            [tab]: result.data || []
          }));
          setPagination(prev => ({
            ...prev,
            [tab]: {
              page: result.pagination?.page || 1,
              total: result.pagination?.total ?? result.total ?? 0,
              totalPages: result.pagination?.totalPages ?? result.totalPages ?? 1,
              hasMore: result.pagination
                ? result.pagination.page < result.pagination.totalPages
                : result.hasMore || false,
              perPage: result.pagination?.perPage || 24
            }
          }));
        }
      } catch (error) {
        console.error(`❌ Error pre-loading ${tab}:`, error);
      }
    });
    
    try {
      await Promise.all(loadPromises);
      console.log('✅ All library tabs pre-loaded');
    } catch (error) {
      console.error('❌ Error pre-loading library tabs:', error);
    }
  }, [connectionStatus.connected]);

  // Pagination navigation functions
  const goToPage = useCallback((type, page) => {
    if (page >= 1 && page <= pagination[type].totalPages) {
      // Update URL for performers tab to enable proper back navigation
      if (type === 'performers' && libraryTab === 'performers') {
        const newParams = new URLSearchParams(searchParams);
        newParams.set('tab', 'performers');
        newParams.set('page', page.toString());
        setSearchParams(newParams, { replace: true });
      } else {
        setCurrentPage(prev => ({
          ...prev,
          [type]: page
        }));
        loadData(type, page);
      }
    }
  }, [pagination, loadData, libraryTab, searchParams, setSearchParams]);

  const goToNextPage = useCallback((type) => {
    const nextPage = currentPage[type] + 1;
    if (nextPage <= pagination[type].totalPages) {
      goToPage(type, nextPage);
    }
  }, [currentPage, pagination, goToPage]);

  const goToPreviousPage = useCallback((type) => {
    const prevPage = currentPage[type] - 1;
    if (prevPage >= 1) {
      goToPage(type, prevPage);
    }
  }, [currentPage, goToPage]);

  const runSync = async () => {
    setSyncStatus(prev => ({ ...prev, isRunning: true, message: 'Starting sync...' }));
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/sync`, {
        method: 'POST'
      });
      const result = await response.json();
      
      if (result.success) {
        setSyncStatus(prev => ({ 
          ...prev, 
          lastSync: new Date().toISOString(),
          message: 'Sync completed successfully'
        }));
        loadData(libraryTab, libraryTab === 'performers' ? performerPage : currentPage[libraryTab]);
      }
    } catch (error) {
      console.error('❌ Error running sync:', error);
      setSyncStatus(prev => ({ ...prev, message: 'Sync failed' }));
    } finally {
      setSyncStatus(prev => ({ ...prev, isRunning: false }));
    }
  };

  const reloadScrapers = async () => {
    setSyncStatus(prev => ({ ...prev, isRunning: true, message: 'Reloading scrapers...' }));
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scrapers/reload`, {
        method: 'POST'
      });
      const result = await response.json();
      
      if (result.success) {
        setSyncStatus(prev => ({ 
          ...prev, 
          message: `Scrapers reloaded: ${result.yamlScrapers} YAML, ${result.codeScrapers} code`
        }));
        // Show success message for a few seconds
        setTimeout(() => {
          setSyncStatus(prev => ({ ...prev, message: null }));
        }, 5000);
      }
    } catch (error) {
      console.error('❌ Error reloading scrapers:', error);
      setSyncStatus(prev => ({ ...prev, message: 'Failed to reload scrapers' }));
    } finally {
      setSyncStatus(prev => ({ ...prev, isRunning: false }));
    }
  };

  // Tag filtering functions
  const addTagFilter = (tagId) => {
    console.log('➕ Adding tag filter:', tagId, 'Current filters:', tagFilter);
    if (!tagFilter.includes(tagId)) {
      const newTagFilter = [...tagFilter, tagId];
      console.log('🔄 New tag filter:', newTagFilter, 'Loading clips...');
      setTagFilter(newTagFilter);
      if (libraryTab === 'clips') {
        loadData('clips', 1, newTagFilter); // Reload clips with new filter
      }
    }
  };

  const removeTagFilter = (tagId) => {
    const newTagFilter = tagFilter.filter(id => id !== tagId);
    setTagFilter(newTagFilter);
    if (libraryTab === 'clips') {
      loadData('clips', 1, newTagFilter); // Reload clips with new filter
    }
  };

  const clearTagFilter = () => {
    setTagFilter([]);
    if (libraryTab === 'clips') {
      loadData('clips', 1, []); // Reload clips with cleared filter
    }
  };

  // Reset tag filter when switching away from clips tab
  const resetTagFilterOnTabChange = () => {
    if (tagFilter.length > 0) {
      setTagFilter([]);
    }
  };

  // Load tags that are actually used on clips
  const loadClipTags = async () => {
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/clips/tags`);
      if (response.ok) {
        const result = await response.json();
        if (result.success) {
          setClipTags(result.data || []);
          console.log('🏷️ Loaded clip tags:', result.data?.length || 0);
        }
      }
    } catch (error) {
      console.error('❌ Error loading clip tags:', error);
    }
  };

  const refreshStats = async () => {
    await Promise.all([
      loadData('scenes', 1),
      loadData('performers', libraryTab === 'performers' ? performerPage : 1),
      loadData('studios', 1),
      loadData('tags', 1),
      loadData('clips', 1)
    ]);
  };

  const loadStats = async () => {
    setStats({ loading: true, error: null });
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/stats`);
      const result = await response.json();
      
      if (result.success) {
        setStats({
          loading: false,
          error: null,
          ...result.stats,
          lastUpdated: new Date().toISOString()
        });
      } else {
        setStats({ loading: false, error: result.error || 'Failed to load stats' });
      }
    } catch (error) {
      console.error('❌ Error loading stats:', error);
      setStats({ loading: false, error: 'Failed to load stats' });
    }
  };

  const handleGetUpNext = async () => {
    setIsLoading(true);
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/next`);
      const result = await response.json();
      
      if (result.success && result.scene) {
        setUpNextData({ scene: result.scene });
        setUpNextScene(result.scene); // Use separate state for Up Next display
      } else if (!result.success) {
        console.log('No unwatched scenes available:', result.message);
        setUpNextData(null);
        setUpNextScene(null);
      }
    } catch (error) {
      console.error('❌ Error getting up next:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const handleMarkWatched = async (sceneId) => {
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${sceneId}/watched`, {
        method: 'POST'
      });
      const result = await response.json();
      
      if (result.success) {
        // Refresh data to reflect the change
        loadData('scenes');
        loadData('clips');
        handleGetUpNext(); // Refresh up next data
      }
    } catch (error) {
      console.error('❌ Error marking scene as watched:', error);
    }
  };

  const handlePlayScene = (scene, startTime = 0) => {
    setVideoPlayer({
      isOpen: true,
      scene: scene,
      clip: null,
      playbackInfo: {
        startTime,
        autoplay: true
      }
    });
  };

  const handlePauseScene = () => {
    setVideoPlayer(prev => ({
      ...prev,
      playbackInfo: {
        ...prev.playbackInfo,
        autoplay: false
      }
    }));
  };

  const handleClipPlay = async () => {
    // Fetch and start playing the next clip
    setIsLoading(true);
    try {
      console.log('🎬 Fetching clip from:', `${config.apiBaseUrl}/api/stash/clips/next`);
      const response = await fetch(`${config.apiBaseUrl}/api/stash/clips/next`);
      console.log('📡 Response status:', response.status, response.statusText);
      
      const result = await response.json();
      console.log('📦 Response data:', result);
      
      if (response.ok && result.clip) {
        console.log('🎬 Starting clip play:', result.clip);
        console.log('🎯 Playback info from server:', result.playbackInfo);
        
        // Use the playback info from the server response
        const playbackInfo = {
          startTime: result.playbackInfo?.startTime || result.clip.startTime || 0,
          endTime: result.playbackInfo?.endTime || result.clip.endTime || 60,
          duration: result.playbackInfo?.duration || result.clip.duration || 60,
          clipIndex: result.clip.clipIndex || 0,
          streamUrl: result.playbackInfo?.streamUrl,
          autoplay: true
        };
        
        setVideoPlayer({
          isOpen: true,
          clip: result.clip,
          scene: result.clip.scene || null,
          playbackInfo: playbackInfo
        });
        
        console.log('� Clip playback info:', playbackInfo);
      } else {
        const errorMsg = result.error || result.message || `HTTP ${response.status}: ${response.statusText}`;
        console.log('❌ Clip request failed:', errorMsg);
        console.log('🔍 Full response:', result);
        alert('No clips available to play: ' + errorMsg);
      }
    } catch (error) {
      console.error('❌ Error getting clip:', error);
      alert('Error loading clip: ' + error.message);
    } finally {
      setIsLoading(false);
    }
  };

  // Handle image tagging
  const handleStartImageTagging = () => {
    setShowImageTagger(true);
  };

  const startSlideshow = async () => {
    console.log('🖼️ Starting slideshow...');
    setSlideshow(prev => ({ ...prev, isLoading: true }));
    
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/images/slideshow?count=20&includeGalleries=true&includeStandalone=true`);
      
      if (!response.ok) {
        throw new Error(`Failed to fetch slideshow images: ${response.status}`);
      }
      
      const result = await response.json();
      console.log('🖼️ Slideshow images response:', result);
      
      if (result.success && result.data && result.data.length > 0) {
        const images = result.data.map(img => ({
          id: img.id,
          path: img.path,
          title: img.title || `Image ${img.id}`,
          url: `${config.apiBaseUrl}/api/stash/image-proxy/image/${img.id}/image`,
          gallery: img.gallery
        }));
        
        console.log('🖼️ Generated images array:', images);
        
        // Enter browser fullscreen automatically
        if (document.documentElement.requestFullscreen) {
          document.documentElement.requestFullscreen();
        } else if (document.documentElement.webkitRequestFullscreen) {
          document.documentElement.webkitRequestFullscreen();
        } else if (document.documentElement.msRequestFullscreen) {
          document.documentElement.msRequestFullscreen();
        }
        
        setSlideshow({
          isActive: true,
          isLoading: false,
          isFullscreen: true,  // Start in fullscreen mode
          isPaused: false,
          showSettings: false,
          includeGalleries: true,
          includeStandalone: true,
          images: images,
          currentIndex: 0,
          autoAdvance: true,
          interval: 3000
        });
      } else {
        console.log('🖼️ No images available for slideshow');
        alert('No images available for slideshow');
        setSlideshow(prev => ({ ...prev, isLoading: false }));
      }
    } catch (error) {
      console.error('Error starting slideshow:', error);
      alert('Error loading slideshow images: ' + error.message);
      setSlideshow(prev => ({ ...prev, isLoading: false }));
    }
  };

  const nextSlide = () => {
    setSlideshow(prev => ({
      ...prev,
      currentIndex: (prev.currentIndex + 1) % prev.images.length
    }));
  };

  const prevSlide = () => {
    setSlideshow(prev => ({
      ...prev,
      currentIndex: prev.currentIndex === 0 ? prev.images.length - 1 : prev.currentIndex - 1
    }));
  };

  const handleSlideshowKeyDown = (e) => {
    switch (e.key) {
      case 'Escape':
        // Exit fullscreen when closing slideshow
        if (document.exitFullscreen) {
          document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        } else if (document.msExitFullscreen) {
          document.msExitFullscreen();
        }
        setSlideshow(prev => ({ ...prev, isActive: false }));
        break;
      case 'ArrowRight':
        nextSlide();
        break;
      case 'ArrowLeft':
        prevSlide();
        break;
      case 'f':
      case 'F':
        toggleSlideshowFullscreen();
        break;
      case ' ':
        setSlideshow(prev => ({ ...prev, isPaused: !prev.isPaused }));
        break;
      default:
        break;
    }
  };

  const toggleSlideshowFullscreen = () => {
    setSlideshow(prev => {
      const newFullscreenState = !prev.isFullscreen;
      
      // Use browser's fullscreen API
      if (newFullscreenState) {
        // Enter fullscreen
        if (document.documentElement.requestFullscreen) {
          document.documentElement.requestFullscreen();
        } else if (document.documentElement.webkitRequestFullscreen) {
          document.documentElement.webkitRequestFullscreen();
        } else if (document.documentElement.msRequestFullscreen) {
          document.documentElement.msRequestFullscreen();
        }
      } else {
        // Exit fullscreen
        if (document.exitFullscreen) {
          document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        } else if (document.msExitFullscreen) {
          document.msExitFullscreen();
        }
      }
      
      return { ...prev, isFullscreen: newFullscreenState };
    });
  };

  const startMixedMode = () => {
    setMixedMode(true);
  };

  const stopMixedMode = () => {
    setMixedMode(false);
  };

  const handleMarkStashWatched = async (sceneId) => {
    return handleMarkWatched(sceneId);
  };

  const handleDeleteStashScene = async (sceneId) => {
    return handleDeleteScene(sceneId);
  };

  const handleDeleteScene = async (sceneId) => {
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${sceneId}`, {
        method: 'DELETE'
      });
      const result = await response.json();
      
      if (result.success) {
        setData(prev => ({
          ...prev,
          scenes: prev.scenes.filter(scene => scene.id !== sceneId)
        }));
        setDeleteSceneId(null);
      }
    } catch (error) {
      console.error('❌ Error deleting scene:', error);
    }
  };

  // Video player event handlers
  const handleVideoPlayerMouseMove = () => {
    setVideoPlayerControlsVisible(true);
  };

  const handleVideoPlayerKeyDown = (e) => {
    if (e.key === 'Escape') {
      if (document.fullscreenElement) {
        document.exitFullscreen();
      }
      setVideoPlayer({ isOpen: false, clip: null, scene: null, playbackInfo: null });
      setAutoSkipRetries(0);
    }
  };

  const toggleVideoFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen();
      setVideoPlayerFullscreen(true);
    } else {
      document.exitFullscreen();
      setVideoPlayerFullscreen(false);
    }
  };

  // Effects
  useEffect(() => {
    checkConnectionStatus();
    // Force clear any persisting tag filters on component mount
    setTagFilter([]);
  }, []);

  useEffect(() => {
    localStorage.setItem('stash-main-tab', mainTab);
    
    // Load stats when switching to stats tab
    if (mainTab === 'stats' && connectionStatus.connected) {
      loadStats();
    }
    
    // Pre-load all library tabs when switching to library tab
    if (mainTab === 'library' && connectionStatus.connected) {
      loadAllLibraryData();
    }
    
    // Note: Removed automatic handleGetUpNext() call for Up Next tab
    // Up Next scene should persist until manually clicking "Next Stash"
  }, [mainTab, connectionStatus.connected, loadAllLibraryData]);

  useEffect(() => {
    if (connectionStatus.connected && libraryTab !== 'images' && libraryTab !== 'performers') {
      // Reset to page 1 when filters change
      setCurrentPage(prev => ({
        ...prev,
        [libraryTab]: 1
      }));

      loadData(libraryTab, 1); // Always start from page 1 when filters change
    }
  }, [libraryTab, sortBy, sortDirection, watchStatusFilter, searchQuery, searchStartsWith, connectionStatus.connected, loadData]);

  useEffect(() => {
    if (!connectionStatus.connected || libraryTab !== 'performers') return;

    const filters = JSON.stringify([sortBy, sortDirection, watchStatusFilter, searchQuery, searchStartsWith]);
    const filtersChanged = performerFiltersRef.current !== null && performerFiltersRef.current !== filters;
    performerFiltersRef.current = filters;
    if (filtersChanged && performerPage !== 1) {
      performerRequestRef.current++;
      const newParams = new URLSearchParams(searchParams);
      newParams.set('tab', 'performers');
      newParams.set('page', '1');
      setSearchParams(newParams, { replace: true });
      return;
    }

    loadData('performers', performerPage);
  }, [connectionStatus.connected, libraryTab, performerPage, sortBy, sortDirection, watchStatusFilter, searchQuery, searchStartsWith, loadData]);

  // Load clip tags when clips tab is selected
  useEffect(() => {
    if (connectionStatus.connected && libraryTab === 'clips') {
      loadClipTags();
    }
  }, [libraryTab, connectionStatus.connected]);

  // Clear tag filter when switching away from clips tab
  useEffect(() => {
    if (libraryTab !== 'clips' && tagFilter.length > 0) {
      setTagFilter([]);
    }
  }, [libraryTab]);

  // Pre-load library data when connection is first established
  useEffect(() => {
    if (connectionStatus.connected) {
      loadAllLibraryData();
    }
  }, [connectionStatus.connected, loadAllLibraryData]);

  const previousNavigation = useRef({ tab: searchParams.get('tab'), mainTab: searchParams.get('mainTab') });
  useEffect(() => {
    const tab = searchParams.get('tab');
    const mainTabParam = searchParams.get('mainTab');
    if (tab === 'performers' || tab === 'images') {
      setMainTab('library');
      setLibraryTab(tab);
    } else if (['upnext', 'library', 'stats', 'wiki'].includes(mainTabParam)) {
      setMainTab(mainTabParam);
      if (mainTabParam === 'library') setLibraryTab('overview');
    } else if (previousNavigation.current.tab === 'images' || previousNavigation.current.mainTab) {
      setMainTab('library');
      setLibraryTab('overview');
    }
    previousNavigation.current = { tab, mainTab: mainTabParam };
  }, [searchParams]);

  return (
    <div className="stash-page">
      {/* Video Player Component */}
      <StashVideoPlayer 
        videoPlayer={videoPlayer}
        videoPlayerFullscreen={videoPlayerFullscreen}
        videoPlayerControlsVisible={videoPlayerControlsVisible}
        setVideoPlayerControlsVisible={setVideoPlayerControlsVisible}
        videoPlayerControlsTimeout={videoPlayerControlsTimeout}
        setVideoPlayerControlsTimeout={setVideoPlayerControlsTimeout}
        autoSkipRetries={autoSkipRetries}
        handleVideoPlayerMouseMove={handleVideoPlayerMouseMove}
        handleVideoPlayerKeyDown={handleVideoPlayerKeyDown}
        toggleVideoFullscreen={toggleVideoFullscreen}
        setVideoPlayer={setVideoPlayer}
        setAutoSkipRetries={setAutoSkipRetries}
        setVideoPlayerFullscreen={setVideoPlayerFullscreen}
        connectionStatus={connectionStatus}
        mixedMode={mixedMode}
        MAX_AUTO_SKIP_RETRIES={10}
      />

      {/* Main Content */}
      <div className="stash-content">
        <div className="header-with-buttons">
          <h1>🎬 Stash Content Browser</h1>
          <div className="header-buttons">
            <button 
              className={`connection-status ${connectionStatus.connected ? 'connected' : 'disconnected'}`}
              onClick={checkConnectionStatus}
              disabled={isLoading}
            >
              {connectionStatus.connected ? '🟢 Connected' : '🔴 Disconnected'}
            </button>
          </div>
        </div>

        {/* Connection Status Display */}
        {!connectionStatus.configured && (
          <div className="connection-warning">
            <p>⚠️ Stash is not configured. Please set up your Stash connection in the Settings page.</p>
          </div>
        )}

        {connectionStatus.configured && !connectionStatus.connected && (
          <div className="connection-warning">
            <p>❌ Cannot connect to Stash at {connectionStatus.stashUrl}</p>
            <p>Please check your connection settings and make sure Stash is running.</p>
          </div>
        )}

        {connectionStatus.connected && (
          <>
            {/* Main Tab Navigation */}
            <div className="main-tabs">
              <button 
                className={mainTab === 'upnext' ? 'active' : ''}
                onClick={() => handleMainTabChange('upnext')}
              >
                🎯 Up Next
              </button>
              <button 
                className={mainTab === 'library' ? 'active' : ''}
                onClick={() => handleMainTabChange('library')}
              >
                📚 Library
              </button>
              <button 
                className={mainTab === 'stats' ? 'active' : ''}
                onClick={() => handleMainTabChange('stats')}
              >
                📊 Stats
              </button>
              <button 
                className={mainTab === 'wiki' ? 'active' : ''}
                onClick={() => handleMainTabChange('wiki')}
              >
                📖 Tag Wiki
              </button>
            </div>

            {/* Tab Content */}
            {mainTab === 'upnext' && (
              <StashUpNextTab 
                data={data}
                pagination={pagination}
                setVideoPlayer={setVideoPlayer}
                slideshow={slideshow}
                setSlideshow={setSlideshow}
                mixedMode={mixedMode}
                setMixedMode={setMixedMode}
                setAutoSkipRetries={setAutoSkipRetries}
                selectedScene={upNextScene}
                setSelectedScene={setUpNextScene}
                handleGetUpNext={handleGetUpNext}
                handleClipPlay={handleClipPlay}
                startSlideshow={startSlideshow}
                startMixedMode={startMixedMode}
                stopMixedMode={stopMixedMode}
                handleMarkStashWatched={handleMarkStashWatched}
                handlePlayScene={handlePlayScene}
                handlePauseScene={handlePauseScene}
                handleDeleteStashScene={handleDeleteStashScene}
                upNextLoading={isLoading}
                markingWatched={false}
                deletingScene={false}
                connectionStatus={connectionStatus}
                isLoading={isLoading}
                upNextData={upNextData}
                onStartImageTagging={handleStartImageTagging}
              />
            )}

            {mainTab === 'library' && (
              <StashLibraryTab 
                libraryTab={libraryTab}
                setLibraryTab={handleLibraryTabChange}
                searchQuery={searchQuery}
                setSearchQuery={setSearchQuery}
                searchStartsWith={searchStartsWith}
                setSearchStartsWith={setSearchStartsWith}
                sortBy={sortBy}
                setSortBy={setSortBy}
                sortDirection={sortDirection}
                setSortDirection={setSortDirection}
                watchStatusFilter={watchStatusFilter}
                setWatchStatusFilter={setWatchStatusFilter}
                currentPage={currentPage}
                setCurrentPage={setCurrentPage}
                data={data}
                pagination={pagination}
                connectionStatus={connectionStatus}
                loadData={loadData}
                isLoading={isLoading}
                contentRenderers={contentRenderers}
                syncStatus={syncStatus}
                runSync={runSync}
                reloadScrapers={reloadScrapers}
                goToPage={goToPage}
                goToNextPage={goToNextPage}
                goToPreviousPage={goToPreviousPage}
                tagFilter={tagFilter}
                addTagFilter={addTagFilter}
                removeTagFilter={removeTagFilter}
                clearTagFilter={clearTagFilter}
                clipTags={clipTags}
                performerSelectionMode={performerSelectionMode}
                setPerformerSelectionMode={setPerformerSelectionMode}
                selectedPerformers={selectedPerformers}
                setShowMergeModal={setShowMergeModal}
              />
            )}

            {mainTab === 'stats' && (
              <StashStatsTab 
                refreshStats={refreshStats}
                isLoading={isLoading}
                data={data}
                pagination={pagination}
                connectionStatus={connectionStatus}
                syncStatus={syncStatus}
                stats={stats}
                loadStats={loadStats}
                setSelectedPerformer={setSelectedPerformer}
              />
            )}

            {mainTab === 'wiki' && (
              <StashWikiTab />
            )}
          </>
        )}
      </div>

      {/* Slideshow Modal */}
      <StashSlideshowModal 
        slideshow={slideshow}
        setSlideshow={setSlideshow}
        nextSlide={nextSlide}
        prevSlide={prevSlide}
        handleSlideshowKeyDown={handleSlideshowKeyDown}
        toggleSlideshowFullscreen={toggleSlideshowFullscreen}
      />

      {/* Modals */}
      <StashModals 
        selectedScene={selectedScene}
        setSelectedScene={setSelectedScene}
        selectedPerformer={selectedPerformer}
        setSelectedPerformer={setSelectedPerformer}
        deleteSceneId={deleteSceneId}
        setDeleteSceneId={setDeleteSceneId}
        handleDeleteScene={handleDeleteScene}
        connectionStatus={connectionStatus}
      />

      {/* Merge Performers Modal */}
      {showMergeModal && selectedPerformers.size >= 2 && (
        <MergePerformersModal
          performers={data.performers.filter(p => selectedPerformers.has(p.id))}
          onClose={() => setShowMergeModal(false)}
          onSuccess={handleMergeSuccess}
        />
      )}

      {/* Image Tagger */}
      {showImageTagger && (
        <ImageTagger
          onClose={() => setShowImageTagger(false)}
          connectionStatus={connectionStatus}
        />
      )}
    </div>
  );
}
