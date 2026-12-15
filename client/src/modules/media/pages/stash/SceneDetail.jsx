import React, { useEffect, useState } from 'react';
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { formatDuration } from '../../../../utils/timeUtils';
import { getSceneDisplayTitle, getSceneImageUrl, formatDate } from '../../utils/stashUtils';
import Button from '../../../../shared/components/Button';
import StashPerformerOverlay from '../../../../components/overlays/StashPerformerOverlay';
import PerformerSwapModal from './components/PerformerSwapModal';
import AddPerformerModal from './components/AddPerformerModal';
import MergePerformersModal from '../../../../components/stash/MergePerformersModal';
import PerformerCheckboxOverlay from '../../../../components/stash/PerformerCheckboxOverlay';
import ScrapeAllReviewModal from './components/ScrapeAllReviewModal';
import EditGroupModal from './components/EditGroupModal';
import { buildSelectedPerformersForApply } from './utils/scrapeReviewSelectionUtils';
import config from '../../../../config';

export default function SceneDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get('returnTo');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selectedPerformer, setSelectedPerformer] = useState(null);
  const [showPerformerChoice, setShowPerformerChoice] = useState(false);
  const [clickedPerformer, setClickedPerformer] = useState(null);
  const [mergedTags, setMergedTags] = useState([]);
  const [showParseModal, setShowParseModal] = useState(false);
  const [parseData, setParseData] = useState(null);
  const [editedTitle, setEditedTitle] = useState('');
  const [editedStudio, setEditedStudio] = useState('');
  const [editedPerformers, setEditedPerformers] = useState([]);
  const [editedFilename, setEditedFilename] = useState('');
  const [isParsing, setIsParsing] = useState(false);
  const [showScrapeModal, setShowScrapeModal] = useState(false);
  const [scrapeUrl, setScrapeUrl] = useState('');
  const [aebnSceneNumber, setAebnSceneNumber] = useState(''); // Scene number for AEBN direct scraping
  const [isScraping, setIsScraping] = useState(false);
  const [scrapeAllStatus, setScrapeAllStatus] = useState(null); // null = hidden, string = shown
  const [scrapeData, setScrapeData] = useState(null);
  const [showScrapeReviewModal, setShowScrapeReviewModal] = useState(false);
  const [selectedMultiSourceResults, setSelectedMultiSourceResults] = useState([]);
  const [reviewPerformerSelections, setReviewPerformerSelections] = useState({});
  const [reviewGroupSelections, setReviewGroupSelections] = useState({});
  const [isSearching, setIsSearching] = useState(false);
  const [searchResults, setSearchResults] = useState(null);
  const [creatingPerformers, setCreatingPerformers] = useState(new Set()); // Track which performers are being created
  const [creatingGroups, setCreatingGroups] = useState(new Set()); // Track which groups are being created
  const [creatingTags, setCreatingTags] = useState(new Set()); // Track which tags are being created
  const [isCreatingMatched, setIsCreatingMatched] = useState(false); // Track if creating a new movie from matched group
  const [fieldSelections, setFieldSelections] = useState({
    title: 'scraped',
    studio: 'scraped', 
    date: 'scraped',
    details: 'scraped',
    image: 'scraped',
    url: 'scraped',
    tags: 'scraped'
  }); // Track which version of each field to use
  const [hoveringPerformer, setHoveringPerformer] = useState(null); // Track which performer is being hovered
  const [showGeviUrlModal, setShowGeviUrlModal] = useState(false);
  const [showStashBoxSearchModal, setShowStashBoxSearchModal] = useState(false);
  const [stashBoxSearchType, setStashBoxSearchType] = useState('fragment'); // 'fragment', 'title', 'performers'
  const [stashBoxSearchQuery, setStashBoxSearchQuery] = useState('');
  const [selectedStashBoxScraper, setSelectedStashBoxScraper] = useState(null);
  const [geviUrlInput, setGeviUrlInput] = useState('');
  const [isSavingGeviUrl, setIsSavingGeviUrl] = useState(false);
  const [parseStudio, setParseStudio] = useState(true);
  const [parseTitle, setParseTitle] = useState(true);
  const [parsePerformers, setParsePerformers] = useState(true);
  const [parseSpaceSeparators, setParseSpaceSeparators] = useState('_');
  const [parsePerformerSeparators, setParsePerformerSeparators] = useState('__');
  const [activeParseTab, setActiveParseTab] = useState('fields');
  const [stashUrl, setStashUrl] = useState(null);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showSwapModal, setShowSwapModal] = useState(false);
  const [performerToSwap, setPerformerToSwap] = useState(null);
  const [isSyncing, setIsSyncing] = useState(false);
  
  // Generic scraper states
  const [availableScrapers, setAvailableScrapers] = useState([]);
  const [selectedScraper, setSelectedScraper] = useState(null);
  
  // Performer selection and merge states
  const [performerSelectionMode, setPerformerSelectionMode] = useState(false);
  const [selectedPerformers, setSelectedPerformers] = useState(new Set());
  const [showMergeModal, setShowMergeModal] = useState(false);
  const [showAddPerformerModal, setShowAddPerformerModal] = useState(false);

  // URL editor states
  const [showUrlEditorModal, setShowUrlEditorModal] = useState(false);
  const [editingUrls, setEditingUrls] = useState([]);
  const [isSavingUrls, setIsSavingUrls] = useState(false);

  // Studio editor states
  const [showStudioEditorModal, setShowStudioEditorModal] = useState(false);
  const [availableStudios, setAvailableStudios] = useState([]);
  const [studioSearchQuery, setStudioSearchQuery] = useState('');
  const [selectedStudioId, setSelectedStudioId] = useState(null);
  const [isUpdatingStudio, setIsUpdatingStudio] = useState(false);

  // Group/Movie search states
  const [showGroupSearchModal, setShowGroupSearchModal] = useState(false);
  const [groupSearchQuery, setGroupSearchQuery] = useState('');
  const [groupSearchResults, setGroupSearchResults] = useState([]);
  const [isSearchingGroups, setIsSearchingGroups] = useState(false);
  const [isAddingGroup, setIsAddingGroup] = useState(false);
  const [showCreateGroupModal, setShowCreateGroupModal] = useState(false);
  
  // Clip aggregate rating
  const [clipAggregateRating, setClipAggregateRating] = useState(null);
  const [clipCount, setClipCount] = useState(0);

  // Scraper search states
  const [showScraperSearchModal, setShowScraperSearchModal] = useState(false);
  const [scraperSearchResults, setScraperSearchResults] = useState(null);
  const [isSearchingScraper, setIsSearchingScraper] = useState(false);
  const [scraperHasResults, setScraperHasResults] = useState(false);
  // Keyword → tag matching state per result item { [itemId]: { matched, unmatched, loading, applying, expanded } }
  const [keywordTagResults, setKeywordTagResults] = useState({});
  // Cast → performer matching state per result item
  const [castPerformerResults, setCastPerformerResults] = useState({});

  const parseSeparatorInput = (value) => {
    if (Array.isArray(value)) {
      return value.map((entry) => String(entry).trim()).filter(Boolean);
    }

    if (typeof value === 'string') {
      return value
        .split(/\r?\n|,/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    }

    return [];
  };

  const persistParserSettings = async (spaceSeparators, performerSeparators) => {
    try {
      await fetch(`${config.apiBaseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filenameParserSpaceSeparators: parseSeparatorInput(spaceSeparators),
          filenameParserPerformerSeparators: parseSeparatorInput(performerSeparators)
        })
      });
    } catch (error) {
      console.warn('Could not persist parser separator settings:', error.message);
    }
  };

  // Fetch Stash URL and persisted parser settings from settings
  useEffect(() => {
    const fetchSettings = async () => {
      try {
        const res = await fetch(`${config.apiBaseUrl}/api/settings`);
        const settings = await res.json();
        if (settings?.stashUrl) {
          setStashUrl(settings.stashUrl);
        }

        const persistedSpaceSeparators = Array.isArray(settings?.filenameParserSpaceSeparators)
          ? settings.filenameParserSpaceSeparators
          : typeof settings?.filenameParserSpaceSeparators === 'string'
            ? settings.filenameParserSpaceSeparators.split(/\r?\n|,/).map((entry) => entry.trim()).filter(Boolean)
            : [];
        const persistedPerformerSeparators = Array.isArray(settings?.filenameParserPerformerSeparators)
          ? settings.filenameParserPerformerSeparators
          : typeof settings?.filenameParserPerformerSeparators === 'string'
            ? settings.filenameParserPerformerSeparators.split(/\r?\n|,/).map((entry) => entry.trim()).filter(Boolean)
            : [];

        if (persistedSpaceSeparators.length > 0) {
          setParseSpaceSeparators(persistedSpaceSeparators.join('\n'));
        }
        if (persistedPerformerSeparators.length > 0) {
          setParsePerformerSeparators(persistedPerformerSeparators.join('\n'));
        }
      } catch (error) {
        console.error('Error fetching settings:', error);
      }
    };
    fetchSettings();
  }, []);

  useEffect(() => {
    const fetchScene = async () => {
      setLoading(true);
      try {
        const res = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`);
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to load scene');
        setData(json.data);
        
        // Merge scene tags with performer tags
        const tagMap = new Map();
        
        // Add scene tags
        if (json.data.tags) {
          json.data.tags.forEach(tag => {
            tagMap.set(tag.id, {
              id: tag.id,
              name: tag.name,
              description: tag.description,
              isSceneTag: true,
              performers: []
            });
          });
        }
        
        // Add performer tags
        if (json.data.performers) {
          json.data.performers.forEach(performer => {
            if (performer.tags && performer.tags.length > 0) {
              performer.tags.forEach(tagWrapper => {
                const tag = tagWrapper.tag;
                if (tagMap.has(tag.id)) {
                  // Tag exists, add performer reference
                  tagMap.get(tag.id).performers.push({
                    id: performer.id,
                    name: performer.name
                  });
                } else {
                  // New tag from performer
                  tagMap.set(tag.id, {
                    id: tag.id,
                    name: tag.name,
                    description: tag.description,
                    isSceneTag: false,
                    performers: [{
                      id: performer.id,
                      name: performer.name
                    }]
                  });
                }
              });
            }
          });
        }
        
        // Convert to sorted array
        const merged = Array.from(tagMap.values()).sort((a, b) => 
          a.name.localeCompare(b.name)
        );
        setMergedTags(merged);
        
        // Fetch available scrapers for this scene
        fetchAvailableScrapers(id);
        
        // Fetch clips for this scene to calculate aggregate rating
        fetchClipsAggregateRating(id);

        // Background-check scraper for this file
        if (json.data.path) {
          const pathParts = json.data.path.split(/[\\/]/);
          const filenameWithoutExt = pathParts[pathParts.length - 1].replace(/\.[^/.]+$/, '');
          fetch(`${config.apiBaseUrl}/api/stash/scraper/gheaven/lookup-filename?filename=${encodeURIComponent(filenameWithoutExt)}`)
            .then(r => r.json())
            .then(result => {
              if (result.success && result.count > 0) {
                setScraperHasResults(true);
                setScraperSearchResults(result);
              }
            })
            .catch(() => {}); // silently ignore scraper errors
        }
        
      } catch (e) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
    };
    fetchScene();
  }, [id]);
  
  // Fetch clips and calculate aggregate rating
  // Re-read the scene after a change (e.g. group links) without the full-page loading state
  const loadScene = async () => {
    try {
      const res = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`);
      const json = await res.json();
      if (json.success) setData(json.data);
    } catch (error) {
      console.error('Error reloading scene:', error);
    }
  };

  const fetchClipsAggregateRating = async (sceneId) => {
    try {
      const res = await fetch(`${config.apiBaseUrl}/api/stash/clips?sceneId=${sceneId}&perPage=999`);
      const json = await res.json();
      
      if (json.success && json.data) {
        const clips = json.data;
        setClipCount(clips.length);
        
        // Calculate average rating from clips that have ratings
        const ratedClips = clips.filter(clip => clip.rating !== null && clip.rating !== undefined && clip.rating > 0);
        
        if (ratedClips.length > 0) {
          const totalRating = ratedClips.reduce((sum, clip) => sum + clip.rating, 0);
          const avgRating = totalRating / ratedClips.length;
          setClipAggregateRating(avgRating);
        } else {
          setClipAggregateRating(null);
        }
      }
    } catch (error) {
      console.error('Error fetching clips for aggregate rating:', error);
    }
  };

  // Fetch available scrapers for the scene
  const fetchAvailableScrapers = async (sceneId) => {
    try {
      const res = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${sceneId}/available-scrapers`);
      const json = await res.json();
      if (json.success && json.data.scrapers) {
        setAvailableScrapers(json.data.scrapers);
        console.log('✅ Available scrapers:', json.data.scrapers);
      }
    } catch (error) {
      console.error('Error fetching available scrapers:', error);
    }
  };

  const handlePerformerClick = (e, performer) => {
    e.preventDefault();
    const performerData = performer.performer || performer;
    setClickedPerformer(performerData);
    setShowPerformerChoice(true);
  };

  const handleViewPerformerDetails = () => {
    if (clickedPerformer) {
      navigate(`/media/stash/performers/${clickedPerformer.id}`);
    }
  };

  const handleShowPerformerOverlay = () => {
    setSelectedPerformer(clickedPerformer);
    setShowPerformerChoice(false);
  };

  const handleApplyScraperTitle = (rawTitle) => {
    const cleanTitle = rawTitle.replace(/:+$/, '').trim();
    setShowScraperSearchModal(false);
    handleParseFilename(cleanTitle);
  };

  const handleMatchKeywords = async (item) => {
    const itemId = item.id;
    setKeywordTagResults(prev => ({ ...prev, [itemId]: { ...(prev[itemId] || {}), loading: true, expanded: true } }));
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scraper/match-keywords`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keywords: item.keywords }),
      });
      const result = await response.json();
      if (result.success) {
        setKeywordTagResults(prev => ({
          ...prev,
          [itemId]: { matched: result.matched, unmatched: result.unmatched, loading: false, applying: false, expanded: true }
        }));
      } else {
        toast.error(result.error || 'Failed to match keywords');
        setKeywordTagResults(prev => ({ ...prev, [itemId]: { ...(prev[itemId] || {}), loading: false } }));
      }
    } catch (err) {
      console.error('Error matching keywords:', err);
      toast.error('Failed to match keywords');
      setKeywordTagResults(prev => ({ ...prev, [itemId]: { ...(prev[itemId] || {}), loading: false } }));
    }
  };

  const handleToggleKeywordTag = (itemId, tagId) => {
    setKeywordTagResults(prev => {
      const state = prev[itemId] || {};
      const deselected = new Set(state.deselected || []);
      if (deselected.has(tagId)) {
        deselected.delete(tagId);
      } else {
        deselected.add(tagId);
      }
      return { ...prev, [itemId]: { ...state, deselected } };
    });
  };

  const handleCreateTagFromKeyword = async (item, keyword) => {
    const itemId = item.id;
    const keywordName = typeof keyword === 'string' ? keyword : keyword.name;
    setKeywordTagResults(prev => ({
      ...prev,
      [itemId]: { ...prev[itemId], creating: { ...(prev[itemId]?.creating || {}), [keywordName]: true } },
    }));
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/tags/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: keywordName }),
      });
      const result = await response.json();
      if (result.success && result.data) {
        const tagData = result.data.tag || result.data;
        const newTag = { id: tagData.id, name: tagData.name, isNew: true };
        toast.success(`Created tag "${keywordName}"`);
        setKeywordTagResults(prev => {
          const state = prev[itemId] || {};
          const matched = [...(state.matched || []), newTag];
          const unmatched = (state.unmatched || []).filter(u => (typeof u === 'string' ? u : u.name) !== keywordName);
          const creating = { ...(state.creating || {}), [keywordName]: false };
          return { ...prev, [itemId]: { ...state, matched, unmatched, creating } };
        });
      } else {
        toast.error(result.error || `Failed to create tag "${keywordName}"`);
        setKeywordTagResults(prev => ({
          ...prev,
          [itemId]: { ...prev[itemId], creating: { ...(prev[itemId]?.creating || {}), [keywordName]: false } },
        }));
      }
    } catch (err) {
      console.error('Error creating tag:', err);
      toast.error('Failed to create tag');
      setKeywordTagResults(prev => ({
        ...prev,
        [itemId]: { ...prev[itemId], creating: { ...(prev[itemId]?.creating || {}), [keywordName]: false } },
      }));
    }
  };

  const handleApplyKeywordTags = async (item) => {
    const itemId = item.id;
    const state = keywordTagResults[itemId];
    if (!state || !state.matched || state.matched.length === 0) return;
    setKeywordTagResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: true } }));
    try {
      const deselected = state.deselected || new Set();
      const toApply = state.matched.filter(t => !deselected.has(t.id));
      if (toApply.length === 0) {
        toast.error('No tags selected to apply');
        setKeywordTagResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: false } }));
        return;
      }
      // Deduplicate: multiple keywords can match the same tag
      const tagIds = [...new Set(toApply.map(t => t.id))];
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/tags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tagIds }),
      });
      const result = await response.json();
      if (result.success) {
        toast.success(`Applied ${tagIds.length} tag${tagIds.length !== 1 ? 's' : ''} to scene`);
        // Refresh scene data to show the new tags
        const refreshed = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`);
        const refreshedResult = await refreshed.json();
        if (refreshedResult.success) setData(refreshedResult.data);
        setKeywordTagResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: false } }));
      } else {
        toast.error(result.error || 'Failed to apply tags');
        setKeywordTagResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: false } }));
      }
    } catch (err) {
      console.error('Error applying keyword tags:', err);
      toast.error('Failed to apply tags');
      setKeywordTagResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: false } }));
    }
  };

  const handleMatchCast = async (item) => {
    const itemId = item.id;
    setCastPerformerResults(prev => ({ ...prev, [itemId]: { ...(prev[itemId] || {}), loading: true, expanded: true } }));
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scraper/match-cast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cast: item.cast }),
      });
      const result = await response.json();
      if (result.success) {
        setCastPerformerResults(prev => ({
          ...prev,
          [itemId]: { matched: result.matched, unmatched: result.unmatched, loading: false, applying: false, expanded: true }
        }));
      } else {
        toast.error(result.error || 'Failed to match cast');
        setCastPerformerResults(prev => ({ ...prev, [itemId]: { ...(prev[itemId] || {}), loading: false } }));
      }
    } catch (err) {
      console.error('Error matching cast:', err);
      toast.error('Failed to match cast');
      setCastPerformerResults(prev => ({ ...prev, [itemId]: { ...(prev[itemId] || {}), loading: false } }));
    }
  };

  const handleToggleCastPerformer = (itemId, performerId) => {
    setCastPerformerResults(prev => {
      const state = prev[itemId] || {};
      const deselected = new Set(state.deselected || []);
      if (deselected.has(performerId)) {
        deselected.delete(performerId);
      } else {
        deselected.add(performerId);
      }
      return { ...prev, [itemId]: { ...state, deselected } };
    });
  };

  const handleCreatePerformerFromCast = async (item, performerName) => {
    const itemId = item.id;
    setCastPerformerResults(prev => ({
      ...prev,
      [itemId]: { ...prev[itemId], creating: { ...(prev[itemId]?.creating || {}), [performerName]: true } },
    }));
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/performers/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: performerName }),
      });
      const result = await response.json();
      if (result.success && result.data?.performer) {
        const newPerformer = { id: result.data.performer.id, name: result.data.performer.name, isNew: true };
        toast.success(`Created performer "${performerName}"`);
        setCastPerformerResults(prev => {
          const state = prev[itemId] || {};
          const matched = [...(state.matched || []), newPerformer];
          const unmatched = (state.unmatched || []).filter(u => (typeof u === 'string' ? u : u.name) !== performerName);
          const creating = { ...(state.creating || {}), [performerName]: false };
          return { ...prev, [itemId]: { ...state, matched, unmatched, creating } };
        });
      } else {
        toast.error(result.error || `Failed to create performer "${performerName}"`);
        setCastPerformerResults(prev => ({
          ...prev,
          [itemId]: { ...prev[itemId], creating: { ...(prev[itemId]?.creating || {}), [performerName]: false } },
        }));
      }
    } catch (err) {
      console.error('Error creating performer:', err);
      toast.error('Failed to create performer');
      setCastPerformerResults(prev => ({
        ...prev,
        [itemId]: { ...prev[itemId], creating: { ...(prev[itemId]?.creating || {}), [performerName]: false } },
      }));
    }
  };

  const handleApplyCastPerformers = async (item) => {
    const itemId = item.id;
    const state = castPerformerResults[itemId];
    if (!state || !state.matched || state.matched.length === 0) return;
    setCastPerformerResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: true } }));
    try {
      const deselected = state.deselected || new Set();
      const toApply = state.matched.filter(p => !deselected.has(p.id));
      if (toApply.length === 0) {
        toast.error('No performers selected to apply');
        setCastPerformerResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: false } }));
        return;
      }
      let applied = 0;
      let skipped = 0;
      for (const performer of toApply) {
        const res = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/performers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ performerId: performer.id }),
        });
        const result = await res.json();
        if (result.success) {
          applied++;
        } else if (result.error?.includes('already in this scene') || result.error?.includes('already')) {
          skipped++;
        } else {
          toast.error(`Failed to add ${performer.name}: ${result.error}`);
        }
      }
      if (applied > 0) {
        toast.success(`Added ${applied} performer${applied !== 1 ? 's' : ''} to scene${skipped > 0 ? ` (${skipped} already present)` : ''}`);
        const refreshed = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`);
        const refreshedResult = await refreshed.json();
        if (refreshedResult.success) setData(refreshedResult.data);
      } else if (skipped > 0) {
        toast.success('All selected performers already on scene');
      }
      setCastPerformerResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: false } }));
    } catch (err) {
      console.error('Error applying cast performers:', err);
      toast.error('Failed to apply performers');
      setCastPerformerResults(prev => ({ ...prev, [itemId]: { ...prev[itemId], applying: false } }));
    }
  };

  const handleSearchScraper = async () => {
    // If results were already pre-fetched on load, just open the modal
    if (scraperSearchResults) {
      setShowScraperSearchModal(true);
      return;
    }

    if (!data?.path) {
      toast.error('No file path available to search');
      return;
    }
    const pathParts = data.path.split(/[\\/]/);
    const fullFilename = pathParts[pathParts.length - 1];
    const filenameWithoutExt = fullFilename.replace(/\.[^/.]+$/, '');

    setIsSearchingScraper(true);
    setScraperSearchResults(null);
    setShowScraperSearchModal(true);

    try {
      const response = await fetch(
        `${config.apiBaseUrl}/api/stash/scraper/gheaven/lookup-filename?filename=${encodeURIComponent(filenameWithoutExt)}`
      );
      const result = await response.json();
      if (result.success) {
        setScraperSearchResults(result);
      } else {
        toast.error(result.error || 'Search failed');
        setScraperSearchResults({ success: false, data: [], count: 0 });
      }
    } catch (error) {
      console.error('Error searching scraper:', error);
      toast.error('Failed to connect to scraper service');
      setScraperSearchResults({ success: false, data: [], count: 0 });
    } finally {
      setIsSearchingScraper(false);
    }
  };

  const handleParseFilename = async (customFilename = null) => {
    if (!data || !data.path) {
      alert('No file path available to parse');
      return;
    }

    // If customFilename is an event object (from button click), set it to null
    if (customFilename && typeof customFilename === 'object' && customFilename.target) {
      customFilename = null;
    }

    setIsParsing(true);

    try {
      const effectiveSpaceSeparators = parseSeparatorInput(parseSpaceSeparators);
      const effectivePerformerSeparators = parseSeparatorInput(parsePerformerSeparators);
      await persistParserSettings(effectiveSpaceSeparators, effectivePerformerSeparators);

      // Extract filename from path if not using custom filename
      if (!customFilename) {
        const pathParts = data.path.split(/[\\/]/);
        const fullFilename = pathParts[pathParts.length - 1];
        const filenameWithoutExt = fullFilename.replace(/\.[^/.]+$/, '');
        setEditedFilename(filenameWithoutExt);
      } else {
        setEditedFilename(customFilename);
      }

      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/parse-filename`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          customFilename: customFilename || undefined,
          parseStudio: parseStudio,
          parseTitle: parseTitle,
          parsePerformers: parsePerformers,
          spaceSeparators: effectiveSpaceSeparators,
          performerSeparators: effectivePerformerSeparators
        })
      });

      const result = await response.json();

      if (result.success) {
        const { parsed, matched, unmatched } = result.data;
        
        // Store parse results and show modal
        setParseData({ parsed, matched, unmatched });
        setEditedTitle(parsed.title || '');
        setEditedStudio(parsed.studio || '');
        setEditedPerformers(parsed.performers || []);
        setShowParseModal(true);
      } else {
        alert(`Failed to parse filename: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error parsing filename:', error);
      alert('Failed to parse filename');
    } finally {
      setIsParsing(false);
    }
  };

  // Helper function to regenerate title based on current performers
  const regenerateTitle = (performers, currentTitle) => {
    if (!currentTitle || !performers || performers.length === 0) {
      return currentTitle;
    }

    // Try to detect if the title follows the pattern: "Performer1 & Performer2 - Scene Title"
    // or "Performer1, Performer2 - Scene Title"
    const separatorMatch = currentTitle.match(/^(.+?)\s*[-–—]\s*(.+)$/);
    
    if (separatorMatch) {
      const performersPart = separatorMatch[1];
      const scenePart = separatorMatch[2];
      
      // Check if the performers part contains performer names
      const hasPerformers = performers.some(p => 
        performersPart.toLowerCase().includes(p.toLowerCase())
      );
      
      if (hasPerformers) {
        // Regenerate with new performer names
        const newPerformersPart = performers.join(' & ');
        return `${newPerformersPart} - ${scenePart}`;
      }
    }
    
    return currentTitle;
  };

  const handleRefreshParse = async () => {
    if (!editedFilename.trim()) {
      alert('Please enter a filename to parse');
      return;
    }
    await handleParseFilename(editedFilename);
  };

  const handleSearchGevi = async () => {
    setIsSearching(true);
    setSearchResults(null);

    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/search-gevi`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        }
      });

      const result = await response.json();

      if (result.success) {
        const { firstPerformer, searchedPerformers, scenes } = result.data;
        
        // Proxy GEVI image URLs to avoid CORS issues
        const scenesWithProxiedImages = scenes.map(scene => {
          if (scene.image && scene.image.startsWith('https://gayeroticvideoindex.com/')) {
            return {
              ...scene,
              image: `${config.apiBaseUrl}/api/stash/gevi-image-proxy?url=${encodeURIComponent(scene.image)}`
            };
          }
          return scene;
        });
        
        if (scenesWithProxiedImages.length === 0) {
          alert(`No scenes found with ${firstPerformer.name} and ${searchedPerformers.join(', ')}`);
        } else {
          setSearchResults({
            firstPerformer,
            searchedPerformers,
            scenes: scenesWithProxiedImages,
            isSceneSearch: true  // Flag to indicate this is scene search (not movie search)
          });
        }
      } else {
        alert(`Failed to search GEVI: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error searching GEVI:', error);
      alert('Failed to search GEVI');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSearchGeviByTitle = async () => {
    setIsSearching(true);
    setSearchResults(null);

    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/search-gevi-by-title`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        }
      });

      const result = await response.json();

      if (result.success) {
        const { studio, searchTitle, scenes } = result.data;
        
        if (scenes.length === 0) {
          alert(`No scenes found for "${searchTitle}" on ${studio.name}'s GEVI page`);
        } else {
          // Set search results in a format compatible with the existing display
          setSearchResults({
            firstPerformer: { name: studio.name },
            secondPerformer: `(Title: "${searchTitle}")`,
            scenes: scenes,
            isSceneSearchByTitle: true  // Flag to indicate this is title search (not movie search)
          });
        }
      } else {
        alert(`Failed to search GEVI by title: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error searching GEVI by title:', error);
      alert('Failed to search GEVI by title');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSearchGeviMovies = async () => {
    // Check if we need to search by title (no performers) or by performers
    const hasEnoughPerformers = data && data.performers && data.performers.length >= 2;
    const hasStudioAndTitle = data?.studio?.geviUrl && data?.title;
    
    if (!hasEnoughPerformers && !hasStudioAndTitle) {
      alert('Scene needs either:\n- At least 2 performers to search by performers, OR\n- A studio with GEVI URL and scene title to search by title');
      return;
    }

    setIsSearching(true);
    setSearchResults(null); // Clear any previous results

    try {
      // If no performers, use title-based search instead
      const endpoint = hasEnoughPerformers 
        ? `${config.apiBaseUrl}/api/stash/scenes/${id}/search-gevi-movies`
        : `${config.apiBaseUrl}/api/stash/scenes/${id}/search-gevi-movies-by-title`;

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        }
      });

      const result = await response.json();

      if (result.success) {
        const { firstPerformer, secondPerformer, movies, searchMethod } = result.data;
        
        if (movies && movies.length > 0) {
          // Set search results to display in modal (using same format as scenes)
          setSearchResults({
            firstPerformer: firstPerformer || { name: 'Studio Movies' },
            secondPerformer: secondPerformer || `Title: "${data.title}"`,
            scenes: movies // Use 'scenes' key for consistency with existing display logic
          });
        } else {
          const searchDescription = searchMethod === 'title' 
            ? `with title "${data.title}" on studio page`
            : `with ${firstPerformer.name} and ${secondPerformer}`;
          alert(`No movies found ${searchDescription}`);
        }
      } else {
        alert(`Failed to search GEVI movies: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error searching GEVI movies:', error);
      alert('Failed to search GEVI movies');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSearchYamlScraper = async () => {
    if (!data?.studio?.scraperName) {
      alert('This studio does not have a scraper configured');
      return;
    }

    if (!data?.performers || data.performers.length === 0) {
      alert('Scene must have at least one performer to search');
      return;
    }

    setIsSearching(true);
    setSearchResults(null);

    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/search-yaml`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          scraperName: data.studio.scraperName
        })
      });

      const result = await response.json();

      if (result.success) {
        const { scenes, performers, source } = result.data;
        
        if (scenes.length === 0) {
          alert(`No scenes found on ${source} with ${performers.map(p => p.name).join(' and ')}`);
        } else {
          setSearchResults({
            firstPerformer: performers[0],
            searchedPerformers: performers.slice(1).map(p => p.name),
            scenes: scenes,
            isSceneSearch: true,
            source: source
          });
        }
      } else {
        alert(`Failed to search ${data.studio.scraperName}: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error searching with YAML scraper:', error);
      alert('Failed to search with YAML scraper');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSearchYamlScraperByTitle = async () => {
    // For Stash native scrapers, use the selected scraper directly
    if (selectedScraper?.isStashNative || selectedScraper?.type === 'StashNativeScraperService') {
      if (!data?.title) {
        alert('Scene must have a title to search');
        return;
      }

      setIsSearching(true);
      setSearchResults(null);

      try {
        const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/search-yaml-title`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            scraperName: selectedScraper.siteName
          })
        });

        const result = await response.json();

        if (result.success) {
          const { scenes, searchedTitle, source } = result.data;
          
          if (scenes.length === 0) {
            alert(`No scenes found on ${source} matching title: "${searchedTitle}"`);
          } else {
            setSearchResults({
              scenes: scenes,
              isSceneSearch: true,
              isSceneSearchByTitle: true,
              searchedTitle: searchedTitle,
              source: source
            });
          }
        } else {
          alert(`Failed to search ${selectedScraper.siteName} by title: ${result.error || 'Unknown error'}`);
        }
      } catch (error) {
        console.error('Error searching with Stash native scraper by title:', error);
        alert('Failed to search with Stash native scraper by title');
      } finally {
        setIsSearching(false);
      }
      return;
    }

    // For YAML scrapers, require studio scraper configuration
    if (!data?.studio?.scraperName) {
      alert('This studio does not have a scraper configured');
      return;
    }

    if (!data?.title) {
      alert('Scene must have a title to search');
      return;
    }

    setIsSearching(true);
    setSearchResults(null);

    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/search-yaml-title`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          scraperName: data.studio.scraperName
          // Don't pass studioUrl - let the scraper use the configured studioSearchUrl pattern
        })
      });

      const result = await response.json();

      if (result.success) {
        const { scenes, searchedTitle, source } = result.data;
        
        if (scenes.length === 0) {
          alert(`No scenes found on ${source} matching title: "${searchedTitle}"`);
        } else {
          setSearchResults({
            scenes: scenes,
            isSceneSearch: true,
            isSceneSearchByTitle: true,
            searchedTitle: searchedTitle,
            source: source
          });
        }
      } else {
        alert(`Failed to search ${data.studio.scraperName} by title: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error searching with YAML scraper by title:', error);
      alert('Failed to search with YAML scraper by title');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSmartScrape = async () => {
    // Smart scraping only works with Stash native scrapers
    if (!selectedScraper?.isStashNative && selectedScraper?.type !== 'StashNativeScraperService') {
      alert('Smart scraping is only available for Stash native scrapers');
      return;
    }

    if (!data?.title && !data?.code && (!data?.urls || data.urls.length === 0)) {
      alert('Scene must have at least a title, code, or URL for smart scraping');
      return;
    }

    setIsSearching(true);
    setSearchResults(null);

    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/smart-scrape`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          scraperName: selectedScraper.siteName
        })
      });

      const result = await response.json();

      if (result.success) {
        const { scenes, sourceMetadata, source } = result.data;
        
        if (scenes.length === 0) {
          alert(`No matches found on ${source} using scene metadata`);
        } else {
          setSearchResults({
            scenes: scenes,
            isSceneSearch: true,
            isSmartScrape: true,
            sourceMetadata: sourceMetadata,
            source: source
          });
        }
      } else {
        alert(`Failed to smart scrape ${selectedScraper.siteName}: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error with smart scraping:', error);
      alert('Failed to smart scrape scene');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSelectSearchResult = (sceneUrl, movieData = null) => {
    // If this is a movie result with existing movie ID, add to groups
    if (movieData && movieData.existingMovieId) {
      handleAddExistingMovieToGroups(movieData.existingMovieId, movieData.title);
    } 
    // If this is a movie result without existing movie, create and add to groups
    else if (movieData && !movieData.existingMovieId) {
      handleCreateAndAddMovie(movieData);
    }
    // Otherwise, it's a scene search result - just populate URL
    else {
      setScrapeUrl(sceneUrl);
      setSearchResults(null); // Clear search results
    }
  };

  const handleAddExistingMovieToGroups = async (movieId, movieTitle) => {
    try {
      setIsSearching(true);
      
      // Fetch the full movie details
      const response = await fetch(`${config.apiBaseUrl}/api/stash/groups/${movieId}`);
      const result = await response.json();

      if (result.success) {
        const movie = result.data;
        
        // Check if scene is already in this movie
        const alreadyLinked = movie.scenes?.some(s => s.id === id);
        if (alreadyLinked) {
          alert(`Scene is already linked to movie "${movieTitle}"`);
          setIsSearching(false);
          return;
        }
        
        // Link the scene to the movie in the database using the existing compilations endpoint
        const linkResponse = await fetch(`${config.apiBaseUrl}/api/stash/compilations/link-scene`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            groupId: movieId,
            sceneId: id
          })
        });
        
        if (!linkResponse.ok) {
          const errorData = await linkResponse.json();
          console.error('Link scene error response:', errorData);
          throw new Error(errorData.error || 'Failed to link scene to movie');
        }
        
        const linkResult = await linkResponse.json();
        console.log('Link scene success response:', linkResult);
        
        // Add to scrapeData matched groups (or create scrapeData if it doesn't exist)
        try {
          setScrapeData(prev => {
            const current = prev || { matched: { groups: [] }, unmatched: { groups: [] } };
            
            // Check if already added
            const alreadyAdded = current.matched?.groups?.some(g => g.id === movieId);
            if (alreadyAdded) {
              return current;
            }
            
            return {
              ...current,
              matched: {
                ...current.matched,
                groups: [
                  ...(current.matched?.groups || []),
                  {
                    id: movie.id,
                    name: movie.name,
                    studio: movie.studio?.name || null,
                    date: movie.date || null,
                    matchedVia: 'existing',
                    url: movie.geviUrl || null
                  }
                ]
              }
            };
          });
        } catch (stateError) {
          console.warn('Failed to update scrapeData state:', stateError);
          // Continue anyway - this is not critical
        }
        
        toast.success(`Scene linked to movie "${movieTitle}"`, {
          duration: 3000,
          position: 'bottom-right'
        });
        setSearchResults(null); // Clear search results
        
        // Reload scene data to show the new group link
        await loadScene();
      } else {
        toast.error(result.error || 'Failed to fetch movie details', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error adding movie to groups:', error);
      alert('Failed to add movie');
    } finally {
      setIsSearching(false);
    }
  };

  const handleCreateAndAddMovie = async (movieData) => {
    try {
      setIsSearching(true);
      
      // Create new movie with GEVI URL
      const response = await fetch(`${config.apiBaseUrl}/api/stash/groups/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: movieData.title,
          geviUrl: movieData.url
        })
      });

      const result = await response.json();

      if (result.success) {
        const newMovie = result.data.group;
        
        // Link the scene to the newly created movie using the existing compilations endpoint
        const linkResponse = await fetch(`${config.apiBaseUrl}/api/stash/compilations/link-scene`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            groupId: newMovie.id,
            sceneId: id
          })
        });
        
        if (!linkResponse.ok) {
          const errorData = await linkResponse.json();
          console.error('Link scene error response:', errorData);
          throw new Error(errorData.error || 'Failed to link scene to movie');
        }
        
        const linkResult = await linkResponse.json();
        console.log('Link scene success response:', linkResult);
        
        // Add to scrapeData matched groups (safely)
        try {
          setScrapeData(prev => {
            const current = prev || { matched: { groups: [] }, unmatched: { groups: [] } };
            return {
              ...current,
              matched: {
                ...current.matched,
                groups: [
                  ...(current.matched?.groups || []),
                  {
                    id: newMovie.id,
                    name: newMovie.name,
                    studio: newMovie.studio?.name || null,
                    date: newMovie.date || null,
                    matchedVia: 'created',
                    url: movieData.url
                  }
                ]
              }
            };
          });
        } catch (stateError) {
          console.warn('Failed to update scrapeData state:', stateError);
          // Continue anyway - this is not critical
        }
        
        toast.success(`Movie "${movieData.title}" created and scene linked`, {
          duration: 3000,
          position: 'bottom-right'
        });
        setSearchResults(null); // Clear search results
        
        // Reload scene data to show the new group link
        await loadScene();
      } else {
        toast.error(result.error || 'Failed to create movie', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error creating movie:', error);
      alert('Failed to create movie');
    } finally {
      setIsSearching(false);
    }
  };

  const handleLinkToExistingMovie = async (movieId) => {
    try {
      setIsSearching(true);
      
      // Link the scene to the existing movie
      const response = await fetch(`${config.apiBaseUrl}/api/stash/groups/${movieId}/add-scene`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          sceneId: id,
          sceneIndex: 0 // Default index
        })
      });

      const result = await response.json();

      if (result.success) {
        toast.success('Scene linked to existing movie', {
          duration: 3000,
          position: 'bottom-right'
        });
        // Navigate to movie detail page
        window.location.href = `/media/stash/groups/${movieId}`;
      } else {
        toast.error(result.error || 'Failed to link scene to movie', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error linking scene to movie:', error);
      alert('Failed to link scene to movie');
    } finally {
      setIsSearching(false);
    }
  };

  const handleCreateNewMovie = async (movieData) => {
    try {
      setIsSearching(true);
      
      // Create new movie with GEVI URL
      const response = await fetch(`${config.apiBaseUrl}/api/stash/groups/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: movieData.title,
          geviUrl: movieData.url
        })
      });

      const result = await response.json();

      if (result.success) {
        // Link the scene to the newly created movie
        const movieId = result.data.group.id;
        
        const linkResponse = await fetch(`${config.apiBaseUrl}/api/stash/groups/${movieId}/add-scene`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            sceneId: id,
            sceneIndex: 0
          })
        });

        const linkResult = await linkResponse.json();

        if (linkResult.success) {
          toast.success('New movie created and scene linked', {
            duration: 3000,
            position: 'bottom-right'
          });
          // Navigate to new movie detail page
          window.location.href = `/media/stash/groups/${movieId}`;
        } else {
          toast.warning(`Movie created but failed to link scene: ${linkResult.error || 'Unknown error'}`, {
            duration: 5000,
            position: 'bottom-right'
          });
        }
      } else {
        alert(`Failed to create movie: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error creating movie:', error);
      alert('Failed to create movie');
    } finally {
      setIsSearching(false);
    }
  };

  // Group/Movie search handlers
  const handleSearchGroups = async () => {
    if (!groupSearchQuery.trim()) {
      return;
    }

    setIsSearchingGroups(true);
    setGroupSearchResults([]);

    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/groups?search=${encodeURIComponent(groupSearchQuery)}&limit=20`);
      const result = await response.json();

      if (result.success) {
        setGroupSearchResults(result.data.groups || []);
      } else {
        alert(`Failed to search groups: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error searching groups:', error);
      alert('Failed to search groups');
    } finally {
      setIsSearchingGroups(false);
    }
  };

  const handleAddGroupToScene = async (groupId, groupName) => {
    try {
      setIsAddingGroup(true);

      // Check if scene is already in this group
      const checkResponse = await fetch(`${config.apiBaseUrl}/api/stash/groups/${groupId}`);
      const checkResult = await checkResponse.json();

      if (checkResult.success) {
        const group = checkResult.data;
        const alreadyLinked = group.scenes?.some(s => s.sceneId === id);
        
        if (alreadyLinked) {
          alert(`Scene is already linked to group "${groupName}"`);
          setIsAddingGroup(false);
          return;
        }
      }

      // Add scene to group
      const response = await fetch(`${config.apiBaseUrl}/api/stash/groups/${groupId}/add-scene`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          sceneId: id
        })
      });

      const result = await response.json();

      if (result.success) {
        toast.success(`Scene added to group "${groupName}"`, {
          duration: 3000,
          position: 'bottom-right'
        });
        setShowGroupSearchModal(false);
        setGroupSearchQuery('');
        setGroupSearchResults([]);
        
        // Reload scene data to show the new group link
        await loadScene();
      } else {
        alert(`Failed to add scene to group: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error adding scene to group:', error);
      alert('Failed to add scene to group');
    } finally {
      setIsAddingGroup(false);
    }
  };

  const handleBackToScrapeResults = () => {
    setScrapeData(prev => {
      if (!prev?.multiSourceResults) {
        return prev;
      }

      return {
        ...prev,
        reviewView: 'list',
        scraped: null,
        matched: null,
        unmatched: null,
        sourceUrl: null,
        source: prev.source
      };
    });
  };

  const handleToggleMultiSourceSelection = (sourceResult, sceneResult, sourceKey) => {
    const key = sourceKey || sourceResult?.endpoint || sourceResult?.id || sourceResult?.name || 'source';
    const sourceName = sourceResult?.name || sourceResult?.endpoint || sourceResult?.id || 'Source';
    const resultKey = [
      sceneResult?.id,
      sceneResult?.url,
      sceneResult?.title,
      sceneResult?.date,
      typeof sceneResult?.studio === 'object' ? sceneResult?.studio?.name : sceneResult?.studio,
      sceneResult?.image
    ].filter(Boolean).join('::') || JSON.stringify(sceneResult || {});

    setSelectedMultiSourceResults(prev => {
      const existingIndex = prev.findIndex(entry => entry.sourceKey === key);
      const candidate = {
        sourceKey: key,
        sourceName,
        resultKey,
        result: sceneResult
      };

      if (existingIndex >= 0) {
        const current = prev[existingIndex];
        const isSameSelection = current?.resultKey === resultKey;
        if (isSameSelection) {
          return prev.filter((_, index) => index !== existingIndex);
        }

        const updated = [...prev];
        updated[existingIndex] = candidate;
        return updated;
      }

      return [...prev, candidate];
    });
  };

  const handleSelectStashBoxResult = async (sceneResult) => {
    if (isScraping) return;

    try {
      setIsScraping(true);
      setShowScrapeReviewModal(false);
      setSearchResults(prev => prev ? { ...prev, isProcessingSelection: true } : null);
      
      console.log(`📦 Processing stash-box result:`, sceneResult.title);
      
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/scrape-stashbox-result`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          scraped: sceneResult,
          skipGeviFollowUp: true
        })
      });

      const result = await response.json();

      if (result.success) {
        const { scraped, matched, unmatched, sourceUrl, source } = result.data;
        
        setSearchResults(null);
        setScrapeData(prev => ({
          ...(prev || {}),
          scraped,
          matched,
          unmatched,
          sourceUrl: sourceUrl,
          source: source,
          reviewView: 'detail'
        }));
        
        setFieldSelections({
          title: 'scraped',
          details: 'scraped',
          url: 'scraped',
          date: 'scraped',
          studio: 'scraped',
          image: 'scraped',
          tags: 'scraped'
        });
        
        setShowScrapeReviewModal(true);
      } else {
        alert(`Failed to process result: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error processing stash-box result:', error);
      alert('Failed to process stash-box result');
    } finally {
      setIsScraping(false);
    }
  };

  const normalizeScraperResultForReview = (sourceResult = {}) => {
    const baseCandidate = sourceResult?.scraped || sourceResult?.metadata || sourceResult?.result || sourceResult || {};
    const rawResult = baseCandidate?.scraped || baseCandidate?.metadata || baseCandidate || {};

    const normalized = {
      ...baseCandidate,
      ...rawResult,
      title: rawResult.title || rawResult.name || baseCandidate?.title || baseCandidate?.name || sourceResult?.title || sourceResult?.name || '',
      studio: typeof rawResult.studio === 'string'
        ? rawResult.studio
        : rawResult.studio?.name || rawResult.studio?.title || baseCandidate?.studio?.name || baseCandidate?.studio?.title || sourceResult?.studio?.name || sourceResult?.studio?.title || '',
      date: rawResult.date || rawResult.releaseDate || rawResult.released || rawResult.release_date || baseCandidate?.date || baseCandidate?.releaseDate || baseCandidate?.released || baseCandidate?.release_date || sourceResult?.date || sourceResult?.releaseDate || sourceResult?.released || sourceResult?.release_date || '',
      details: rawResult.details || rawResult.synopsis || rawResult.description || rawResult.summary || baseCandidate?.details || baseCandidate?.synopsis || baseCandidate?.description || baseCandidate?.summary || sourceResult?.details || sourceResult?.synopsis || sourceResult?.description || sourceResult?.summary || '',
      image: rawResult.image || rawResult.originalImage || rawResult.displayImage || baseCandidate?.image || baseCandidate?.originalImage || baseCandidate?.displayImage || sourceResult?.image || sourceResult?.originalImage || sourceResult?.displayImage || '',
      url: rawResult.url || rawResult.sourceUrl || rawResult.urls?.[0] || baseCandidate?.url || baseCandidate?.sourceUrl || baseCandidate?.urls?.[0] || sourceResult?.url || sourceResult?.sourceUrl || sourceResult?.urls?.[0] || '',
      performers: rawResult.performers || rawResult.cast || baseCandidate?.performers || baseCandidate?.cast || sourceResult?.performers || sourceResult?.cast || [],
      tags: rawResult.tags || baseCandidate?.tags || sourceResult?.tags || [],
      episodeUrls: Array.isArray(rawResult.episodeUrls)
        ? rawResult.episodeUrls
        : Array.isArray(rawResult.urls)
          ? rawResult.urls
          : Array.isArray(baseCandidate?.episodeUrls)
            ? baseCandidate.episodeUrls
            : Array.isArray(baseCandidate?.urls)
              ? baseCandidate.urls
              : Array.isArray(sourceResult?.episodeUrls)
                ? sourceResult.episodeUrls
                : Array.isArray(sourceResult?.urls)
                  ? sourceResult.urls
                  : [],
      urls: Array.isArray(rawResult.urls)
        ? rawResult.urls
        : rawResult.url
          ? [rawResult.url]
          : Array.isArray(baseCandidate?.urls)
            ? baseCandidate.urls
            : baseCandidate?.url
              ? [baseCandidate.url]
              : Array.isArray(sourceResult?.urls)
                ? sourceResult.urls
                : sourceResult?.url
                  ? [sourceResult.url]
                  : []
    };

    return normalized;
  };

  const handleShowSelectedMultiSourceResults = async () => {
    if (!selectedMultiSourceResults.length) {
      toast.error('Select at least one scene to continue');
      return;
    }

    try {
      setIsScraping(true);

      const detailResults = [];
      for (const selection of selectedMultiSourceResults) {
        const sceneResult = selection.result;
        if (!sceneResult) continue;

        const normalizedScraped = normalizeScraperResultForReview(sceneResult);
        console.log(`[Multi-Source Review] Processing selection "${selection.sourceName || selection.sourceKey}" for tag matching`, {
          title: normalizedScraped.title,
          tags: normalizedScraped.tags,
          source: normalizedScraped.source || selection.sourceName || 'multi-selection'
        });

        let processedResult = {
          sourceName: selection.sourceName,
          sourceKey: selection.sourceKey,
          scraped: normalizedScraped,
          matched: {
            performers: sceneResult?.matchedPerformers?.matched || sceneResult?.matched?.performers || [],
            tags: [],
            studio: null,
            groups: sceneResult?.matched?.groups || []
          },
          unmatched: {
            performers: sceneResult?.matchedPerformers?.unmatched || sceneResult?.unmatched?.performers || [],
            tags: [],
            groups: sceneResult?.unmatched?.groups || []
          },
          sourceUrl: normalizedScraped.url || '',
          source: normalizedScraped.source || selection.sourceName || 'multi-selection',
          result: sceneResult
        };

        try {
          const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/scrape-stashbox-result`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              scraped: normalizedScraped,
              skipGeviFollowUp: true
            })
          });

          const result = await response.json();
          if (result.success) {
            const serverData = result.data || {};
            processedResult = {
              ...processedResult,
              scraped: serverData.scraped || normalizedScraped,
              matched: {
                performers: serverData.matched?.performers || processedResult.matched.performers || [],
                tags: serverData.matched?.tags || [],
                studio: serverData.matched?.studio || null,
                groups: serverData.matched?.groups || processedResult.matched.groups || []
              },
              unmatched: {
                performers: serverData.unmatched?.performers || processedResult.unmatched.performers || [],
                tags: serverData.unmatched?.tags || [],
                groups: processedResult.unmatched.groups || []
              },
              sourceUrl: serverData.sourceUrl || normalizedScraped.url || '',
              source: serverData.source || normalizedScraped.source || selection.sourceName || 'multi-selection'
            };

            console.log(`[Multi-Source Review] Processed selection "${selection.sourceName || selection.sourceKey}"`, {
              matchedTags: processedResult.matched.tags.map((tag) => tag?.name || tag),
              unmatchedTags: processedResult.unmatched.tags.map((tag) => (typeof tag === 'string' ? tag : tag?.name))
            });
          } else {
            console.warn(`[Multi-Source Review] Failed to process selection "${selection.sourceName || selection.sourceKey}"`, result.error || 'Unknown error');
          }
        } catch (error) {
          console.error(`[Multi-Source Review] Error processing selection "${selection.sourceName || selection.sourceKey}"`, error);
        }

        detailResults.push(processedResult);
      }

      // Merge matched tags from all results so a GEVI result (no tags) first in the list
      // doesn't wipe out tags matched by a subsequent stash-box result.
      const allMatchedTags = detailResults.flatMap((r) => r.matched?.tags || []);
      const deduplicatedMatchedTags = [
        ...new Map(allMatchedTags.filter((t) => t?.id).map((t) => [t.id, t])).values()
      ];

      // Merge matched performers across all results, preferring entries that have actionCode.
      const matchedPerformerMap = new Map();
      for (const result of detailResults) {
        for (const p of (result.matched?.performers || [])) {
          if (!p?.id) continue;
          const existing = matchedPerformerMap.get(p.id);
          if (!existing || (!existing.actionCode && p.actionCode)) {
            matchedPerformerMap.set(p.id, p);
          }
        }
      }
      const mergedMatchedPerformers = [...matchedPerformerMap.values()];

      setScrapeData(prev => ({
        ...(prev || {}),
        reviewView: 'selected-detail',
        selectedResults: detailResults,
        scraped: detailResults[0]?.scraped || null,
        matched: {
          ...(detailResults[0]?.matched || {}),
          performers: mergedMatchedPerformers,
          tags: deduplicatedMatchedTags
        },
        unmatched: detailResults[0]?.unmatched || null,
        sourceUrl: detailResults[0]?.sourceUrl || null,
        source: detailResults[0]?.source || prev?.source || 'multi-selection'
      }));

      setFieldSelections({
        title: 'scraped',
        details: 'scraped',
        url: 'scraped',
        date: 'scraped',
        studio: 'scraped',
        image: 'scraped',
        tags: 'scraped'
      });
      setReviewGroupSelections({});
    } catch (error) {
      console.error('Error loading selected multi-source results:', error);
      toast.error('Failed to load selected results');
    } finally {
      setIsScraping(false);
    }
  };

  const handleScrapeAll = async () => {
    try {
      setIsScraping(true);
      const hasPerformers = (data?.performers || []).length > 0;
      const hasUrls = Boolean(data?.url) || Boolean(data?.geviUrl) || (Array.isArray(data?.episodeUrls) && data.episodeUrls.length > 0);
      setScrapeAllStatus(!hasPerformers && !hasUrls && data?.title
        ? `Searching GEVI and AEBN for “${data.title}” as a movie…`
        : 'Contacting stash-box sources…');

      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/scrape-all`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        }
      });

      setScrapeAllStatus('Processing results…');

      const result = await response.json();
      if (result.success) {
        const sources = result.data?.sources || [];

        setScrapeData({
          multiSourceResults: sources,
          source: 'stash-box-multi',
          reviewView: 'list'
        });
        setSelectedMultiSourceResults([]);
        setReviewGroupSelections({});
        setFieldSelections({
          title: 'scraped',
          details: 'scraped',
          url: 'scraped',
          date: 'scraped',
          studio: 'scraped',
          image: 'scraped',
          tags: 'scraped'
        });
        setShowScrapeReviewModal(true);
        toast.success(result.message || 'Scrape All workflow completed');
      } else {
        setScrapeAllStatus(null);
        toast.error(result.error || 'Failed to start Scrape All workflow');
      }
    } catch (error) {
      console.error('Error starting Scrape All workflow:', error);
      setScrapeAllStatus(null);
      toast.error('Failed to start Scrape All workflow');
    } finally {
      setScrapeAllStatus(null);
      setIsScraping(false);
    }
  };

  const handleScrapeGevi = async () => {
    // Check if this is a stash-box scraper (doesn't need URL)
    const isStashBox = selectedScraper?.isStashBox || selectedScraper?.type === 'stash-box';
    
    if (!isStashBox && !scrapeUrl.trim()) {
      alert(`Please enter a ${selectedScraper ? selectedScraper.siteName : 'GEVI'} URL`);
      return;
    }

    setIsScraping(true);

    try {
      let endpoint, requestBody;
      
      if (isStashBox) {
        // Stash-box fragment scraping - uses scene's existing metadata
        endpoint = `/api/stash/scenes/${id}/scrape-stashbox`;
        requestBody = {
          endpoint: selectedScraper.endpoint
        };
        console.log(`📦 Fragment scraping with ${selectedScraper.name} from ${selectedScraper.endpoint}`);
      } else if (selectedScraper) {
        // YAML scraper with URL
        endpoint = `/api/stash/scenes/${id}/scrape-generic`;
        requestBody = { 
          url: scrapeUrl, 
          scraperName: selectedScraper.siteName,
          // Include scene number for AEBN if provided
          ...(selectedScraper.siteName === 'AEBN' && aebnSceneNumber ? { sceneNumber: parseInt(aebnSceneNumber) } : {})
        };
        console.log(`🔍 Scraping with ${selectedScraper.siteName}:`, scrapeUrl);
        if (selectedScraper.siteName === 'AEBN' && aebnSceneNumber) {
          console.log(`   - Direct scene number: ${aebnSceneNumber}`);
        }
      } else {
        // GEVI scraping
        endpoint = `/api/stash/scenes/${id}/scrape-gevi`;
        requestBody = { url: scrapeUrl };
        console.log(`🔍 Scraping with GEVI:`, scrapeUrl);
      }

      const response = await fetch(`${config.apiBaseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
      });

      const result = await response.json();

      if (result.success) {
        const { scraped, matched, unmatched, sourceUrl, source } = result.data;
        
        console.log('🔍 Scraped data received:', scraped);
        console.log('📸 Image URL:', scraped.image);
        console.log('🔗 Source URL:', sourceUrl);
        console.log('🏷️  Scraper Source:', source);
        
        // Store original image URL for sending to Stash
        const originalImageUrl = scraped.image;
        
        // Convert GEVI image URL to proxied URL for browser display (to avoid CORS issues)
        let displayImageUrl = scraped.image;
        if (scraped.image && scraped.image.startsWith('https://gayeroticvideoindex.com/')) {
          displayImageUrl = `${config.apiBaseUrl}/api/stash/gevi-image-proxy?url=${encodeURIComponent(scraped.image)}`;
          console.log('📸 Proxied Image URL for display:', displayImageUrl);
        }
        
        // Store scrape results with both URLs and source URL
        setScrapeData({ 
          scraped: {
            ...scraped,
            image: displayImageUrl, // For browser display
            originalImage: originalImageUrl // For sending to Stash
          }, 
          matched, 
          unmatched,
          sourceUrl: sourceUrl, // Store the source URL for saving later
          source: source // Store the scraper source to determine if it's GEVI
        });
        
        // Reset field selections to prefer scraped data by default
        setFieldSelections({
          title: 'scraped',
          studio: 'scraped',
          date: 'scraped',
          details: 'scraped',
          image: 'scraped',
          url: 'scraped',
          tags: 'scraped'
        });
        
        setShowScrapeModal(false);
        setShowScrapeReviewModal(true);
        
        // Pre-fill edit fields
        setEditedTitle(scraped.title || data.title || '');
        setEditedStudio(scraped.studio || '');
        
        // Build performer list from matched + unmatched (handle both string and object formats)
        const performerNames = [
          ...matched.performers.map(p => p.name),
          ...unmatched.performers.map(p => typeof p === 'string' ? p : p.name)
        ];
        setEditedPerformers(performerNames);
      } else {
        alert(`Failed to scrape GEVI: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error scraping GEVI:', error);
      alert('Failed to scrape GEVI');
    } finally {
      setIsScraping(false);
    }
  };

  const handleAcceptScrape = async (options = {}) => {
    const { onSuccess } = options;

    try {
      const allScrapedPerformers = (scrapeData?.selectedResults || [])
        .flatMap((r) => r?.scraped?.performers || [])
        .concat(scrapeData?.scraped?.performers || []);

      const selectedPerformersForApply = buildSelectedPerformersForApply({
        matchedPerformers: scrapeData?.matched?.performers || [],
        scrapedPerformers: allScrapedPerformers,
        performerSelections: reviewPerformerSelections
      });
      const selectedPerformerIds = new Set(selectedPerformersForApply.map(entry => entry.id).filter(Boolean));

      // Update performer URLs for matched performers if scraped URL is available
      for (const matchedPerformer of scrapeData.matched.performers) {
        if (selectedPerformerIds.has(matchedPerformer.id) && matchedPerformer.scrapedUrl) {
          try {
            console.log(`📝 Updating URL for performer ${matchedPerformer.name}: ${matchedPerformer.scrapedUrl}`);
            // CRITICAL: Only send newUrls, NOT name or other fields
            // This prevents wiping performer data (especially aliases) when matched via alias
            const updateResponse = await fetch(`${config.apiBaseUrl}/api/stash/performers/${matchedPerformer.id}`, {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                newUrls: [matchedPerformer.scrapedUrl]
              })
            });
            
            const updateResult = await updateResponse.json();
            if (updateResult.success) {
              console.log(`✅ Updated URL for ${matchedPerformer.name}`);
            } else {
              console.warn(`⚠️ Failed to update URL for ${matchedPerformer.name}:`, updateResult.error);
            }
          } catch (error) {
            console.error(`❌ Error updating URL for ${matchedPerformer.name}:`, error);
          }
        }
      }
      
      console.warn('════ ACTION CODE DEBUG ════');
      console.warn('matched.performers:', JSON.stringify(scrapeData?.matched?.performers?.map(p => ({ name: p?.name, id: p?.id, actionCode: p?.actionCode })), null, 2));
      console.warn('scraped.performers:', JSON.stringify((scrapeData?.scraped?.performers || []).map(p => ({ name: p?.name, actionCode: p?.actionCode })), null, 2));
      console.warn('selectedPerformersForApply:', JSON.stringify(selectedPerformersForApply?.map(p => ({ name: p?.name, id: p?.id, actionCode: p?.actionCode })), null, 2));
      console.warn('════════════════════════════');

      // Create any performers the user marked as new before building the payload.
      for (const entry of selectedPerformersForApply) {
        if (entry.selectionValue !== '__ADD_NEW__' || entry.id) continue;
        const scrapedPerformer = allScrapedPerformers.find(
          (sp) => sp?.url && String(sp?.name || '').trim().toLowerCase() === String(entry.originalName || entry.name).trim().toLowerCase()
        );
        const createRes = await fetch(`${config.apiBaseUrl}/api/stash/performers/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: entry.originalName || entry.name, url: scrapedPerformer?.url || null, aliases: [] })
        });
        const createResult = await createRes.json();
        if (!createRes.ok || !createResult.success || !createResult.data?.performer?.id) {
          throw new Error(`Failed to create performer "${entry.name}": ${createResult.error || 'No performer returned'}`);
        }
        entry.id = createResult.data.performer.id;
        console.log(`✅ Created new performer "${entry.name}" → ${entry.id}`);
      }

      // Keep performerIds and actionCodes aligned — filter both together.
      const pairedPerformers = selectedPerformersForApply.filter((entry) => entry.id);
      const performerIds = pairedPerformers.map((entry) => entry.id);
      const actionCodes = pairedPerformers.map((entry) => entry.actionCode || null);

      // Determine studio ID if matched
      const studioId = scrapeData.matched.studio ? scrapeData.matched.studio.id : null;

      // Collect matched tag IDs
      const tagIds = scrapeData.matched.tags?.map(t => t.id) || [];

      const getFieldSelectionValue = (fieldName) => {
        const selectedValue = fieldSelections?.[fieldName] || 'scraped';

        if (fieldName === 'tags' && Array.isArray(selectedValue)) {
          return selectedValue;
        }

        if (selectedValue === 'scraped') {
          const candidate = scrapeData?.scraped || {};
          switch (fieldName) {
            case 'title': return candidate.title || '';
            case 'studio': return typeof candidate.studio === 'string' ? candidate.studio : candidate.studio?.name || '';
            case 'details': return candidate.details || '';
            case 'date': return candidate.date || '';
            case 'url': return candidate.url || '';
            case 'image': return candidate.originalImage || candidate.image || null;
            case 'performers': return Array.isArray(candidate.performers) ? candidate.performers : [];
            case 'groups': {
              const matchedGroups = Array.isArray(scrapeData?.matched?.groups) && scrapeData.matched.groups.length > 0
                ? scrapeData.matched.groups
                : (Array.isArray(candidate.groups) ? candidate.groups : []);
              const sourceKey = 'scraped';
              return matchedGroups.map((group) => {
                const selectionKey = `${sourceKey}::${group?.originalName || group?.name || ''}`;
                const selectedGroupId = reviewGroupSelections?.[selectionKey];
                if (!selectedGroupId || group?.id === selectedGroupId) return group;
                const alternatives = Array.isArray(group?.alternatives) ? group.alternatives : [];
                const selectedAlternative = alternatives.find((alt) => alt?.id === selectedGroupId);
                if (!selectedAlternative) return group;
                return {
                  ...selectedAlternative,
                  alternatives,
                  originalName: group.originalName || group.name,
                  matched: true
                };
              });
            }
            case 'episodeUrls': return Array.isArray(candidate.episodeUrls) ? candidate.episodeUrls : (Array.isArray(candidate.urls) ? candidate.urls : []);
            case 'tags': return Array.isArray(candidate.tags) ? candidate.tags : [];
            default: return null;
          }
        }

        if (selectedValue === 'existing') {
          switch (fieldName) {
            case 'title': return data.title || '';
            case 'studio': return data.studio?.name || data.studio || '';
            case 'details': return data.details || '';
            case 'date': return data.date || '';
            case 'url': return data.url || data.urls?.[0] || '';
            case 'image': return null;
            case 'performers': return data.performers || [];
            case 'groups': return data.groups || [];
            case 'episodeUrls': return Array.isArray(data.episodeUrls) ? data.episodeUrls : (Array.isArray(data.urls) ? data.urls : []);
            case 'tags': return Array.isArray(data.tags) ? data.tags : [];
            default: return null;
          }
        }

        const selectedResult = (scrapeData?.selectedResults || []).find((entry) => {
          return (entry?.sourceKey || entry?.sourceName || '') === selectedValue;
        });

        const candidate = selectedResult?.scraped || selectedResult?.result || selectedResult || {};

        switch (fieldName) {
          case 'title': return candidate.title || candidate.name || '';
          case 'studio': return typeof candidate.studio === 'string' ? candidate.studio : candidate.studio?.name || '';
          case 'details': return candidate.details || candidate.synopsis || candidate.description || candidate.summary || '';
          case 'date': return candidate.date || candidate.releaseDate || candidate.released || candidate.release_date || '';
          case 'url': return candidate.url || candidate.sourceUrl || candidate.urls?.[0] || '';
          case 'image': return candidate.originalImage || candidate.image || candidate.displayImage || null;
          case 'performers': return Array.isArray(candidate.performers) ? candidate.performers : [];
          case 'groups': {
            const matchedGroups = Array.isArray(selectedResult?.matched?.groups) && selectedResult.matched.groups.length > 0
              ? selectedResult.matched.groups
              : (Array.isArray(candidate.groups) ? candidate.groups : []);
            const sourceKey = selectedResult?.sourceKey || selectedResult?.sourceName || selectedValue;
            return matchedGroups.map((group) => {
              const selectionKey = `${sourceKey}::${group?.originalName || group?.name || ''}`;
              const selectedGroupId = reviewGroupSelections?.[selectionKey];
              if (!selectedGroupId || group?.id === selectedGroupId) return group;
              const alternatives = Array.isArray(group?.alternatives) ? group.alternatives : [];
              const selectedAlternative = alternatives.find((alt) => alt?.id === selectedGroupId);
              if (!selectedAlternative) return group;
              return {
                ...selectedAlternative,
                alternatives,
                originalName: group.originalName || group.name,
                matched: true
              };
            });
          }
          case 'episodeUrls': return Array.isArray(candidate.episodeUrls) ? candidate.episodeUrls : (Array.isArray(candidate.urls) ? candidate.urls : []);
          case 'tags': return Array.isArray(candidate.tags) ? candidate.tags : [];
          default: return null;
        }
      };

      const selectedGroups = getFieldSelectionValue('groups');
      const groupsForApply = Array.isArray(selectedGroups) ? selectedGroups : [];
      const groupsWithIds = groupsForApply.filter((group) => group && group.id);
      const groupIds = groupsWithIds.map((group) => group.id);
      const sceneNumbers = groupsWithIds.map((group) => group.sceneNumber || null);

      console.log('🎬 [Scene Update] Groups selected for apply:', groupsForApply);
      console.log('🎬 [Scene Update] Group IDs:', groupIds);
      console.log('🎬 [Scene Update] Scene Numbers:', sceneNumbers);

      // Build update payload based on field selections
      const updatePayload = {
        performerIds: performerIds,
        actionCodes: actionCodes,
        tagIds: tagIds,
        groupIds: groupIds,
        sceneNumbers: sceneNumbers  // Pass scene numbers for AEBN movies
      };

      // Add fields based on user selection
      const selectedTitle = getFieldSelectionValue('title');
      if (selectedTitle !== null) {
        updatePayload.title = selectedTitle;
      }

      const selectedStudio = getFieldSelectionValue('studio');
      if (selectedStudio !== null && selectedStudio !== '') {
        updatePayload.studio = selectedStudio;
        updatePayload.studioId = fieldSelections.studio === 'existing' ? (data.studio?.id || null) : studioId;
      } else if (fieldSelections.studio === 'existing') {
        updatePayload.studio = data.studio?.name || null;
        updatePayload.studioId = data.studio?.id || null;
      }

      const selectedDetails = getFieldSelectionValue('details');
      if (selectedDetails !== null && selectedDetails !== '') {
        updatePayload.details = selectedDetails;
      } else if (fieldSelections.details === 'existing') {
        updatePayload.details = data.details;
      }

      const selectedDate = getFieldSelectionValue('date');
      if (selectedDate !== null && selectedDate !== '') {
        updatePayload.date = selectedDate;
      } else if (fieldSelections.date === 'existing') {
        updatePayload.date = data.date;
      }

      const selectedUrl = getFieldSelectionValue('url');
      if (selectedUrl) {
        updatePayload.url = selectedUrl;
        // Only update geviUrl if the scraper source is GEVI
        // This prevents non-GEVI scrapers from overwriting the GEVI URL
        if (scrapeData.source && scrapeData.source.toLowerCase().includes('gevi')) {
          updatePayload.geviUrl = scrapeData.sourceUrl;
          console.log('📎 [URL Update] GEVI scraper detected - updating geviUrl:', scrapeData.sourceUrl);
        } else {
          console.log('📎 [URL Update] Non-GEVI scraper detected - preserving existing geviUrl');
        }
        
        // Collect all URLs from scraped data
        const allScrapedUrls = [];
        
        // Add main URL if it exists
        if (selectedUrl) {
          allScrapedUrls.push(selectedUrl);
        }
        
        // Add urls array if it exists (stash-box returns this)
        const selectedUrlCollection = getFieldSelectionValue('episodeUrls');
        if (Array.isArray(selectedUrlCollection) && selectedUrlCollection.length > 0) {
          allScrapedUrls.push(...selectedUrlCollection);
        }

        // Collect episode URLs from every selected source, not just the chosen one.
        for (const sel of (scrapeData?.selectedResults || [])) {
          const candidate = sel?.scraped || sel?.result || sel || {};
          const urls = Array.isArray(candidate.episodeUrls)
            ? candidate.episodeUrls
            : Array.isArray(candidate.urls)
              ? candidate.urls
              : [];
          urls.forEach((u) => { if (u) allScrapedUrls.push(u); });
          if (candidate.url) allScrapedUrls.push(candidate.url);
        }
        
        // Remove duplicates
        updatePayload.episodeUrls = [...new Set(allScrapedUrls.filter(Boolean))];
        
        console.log('📎 [URL Update] Including URLs in payload:');
        console.log('   - Main URL:', updatePayload.url);
        console.log('   - Scraper Source:', scrapeData.source);
        console.log('   - All URLs to add:', updatePayload.episodeUrls);
        console.log('   - Total URLs to add:', updatePayload.episodeUrls.length);
      } else if (fieldSelections.url === 'existing') {
        // Keep existing URLs - don't send url fields
        console.log('📎 [URL Update] Keeping existing URLs (not sending url fields)');
      }

      const selectedImage = getFieldSelectionValue('image');
      if (selectedImage && fieldSelections.image !== 'existing') {
        updatePayload.coverImage = selectedImage;
      }

      const selectedTags = getFieldSelectionValue('tags');
      const selectedTagNames = (Array.isArray(selectedTags) ? selectedTags : [])
        .map((tag) => typeof tag === 'string' ? tag : (tag?.name || tag?.tag?.name || ''))
        .map((name) => String(name || '').trim())
        .filter(Boolean);

      if (fieldSelections.tags === 'existing') {
        console.log('🏷️ [TAG UPDATE] Keeping existing scene tags');
      } else if (selectedTagNames.length > 0) {
        const normalizeTagLookupValue = (value) => String(value || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const collectTagLookupCandidates = (tagEntry) => {
          if (!tagEntry) return [];

          const candidates = [];
          const addCandidate = (candidate) => {
            if (!candidate) return;
            if (Array.isArray(candidate)) {
              candidate.forEach(addCandidate);
              return;
            }
            if (typeof candidate === 'string') {
              const trimmed = candidate.trim();
              if (trimmed) candidates.push(trimmed);
              return;
            }
            if (typeof candidate === 'object') {
              if (typeof candidate.name === 'string' && candidate.name.trim()) candidates.push(candidate.name.trim());
              if (typeof candidate.alias === 'string' && candidate.alias.trim()) candidates.push(candidate.alias.trim());
              if (candidate.alias && typeof candidate.alias === 'object') {
                if (typeof candidate.alias.name === 'string' && candidate.alias.name.trim()) candidates.push(candidate.alias.name.trim());
                if (typeof candidate.alias.alias === 'string' && candidate.alias.alias.trim()) candidates.push(candidate.alias.alias.trim());
              }
              if (typeof candidate.aliases === 'string' && candidate.aliases.trim()) {
                candidate.aliases.split(',').map((part) => part.trim()).filter(Boolean).forEach((part) => candidates.push(part));
              }
              if (Array.isArray(candidate.aliases)) {
                candidate.aliases.forEach(addCandidate);
              }
              if (candidate.tag) {
                addCandidate(candidate.tag);
              }
            }
          };

          addCandidate(tagEntry);

          return Array.from(new Set(candidates.filter(Boolean)));
        };

        const matchedTagLookup = new Map(
          [
            ...(data?.tags || []),
            ...(scrapeData?.matched?.tags || [])
          ]
            .filter((tag) => tag?.id)
            .flatMap((tag) => collectTagLookupCandidates(tag).map((candidate) => [normalizeTagLookupValue(candidate), tag.id]))
        );

        const resolvedTagIds = [];
        selectedTagNames.forEach((tagName) => {
          const tagId = matchedTagLookup.get(normalizeTagLookupValue(tagName));
          if (tagId) {
            resolvedTagIds.push(tagId);
          }
        });

        if (resolvedTagIds.length > 0) {
          updatePayload.tagIds = Array.from(new Set(resolvedTagIds));
          console.log('🏷️ [TAG UPDATE] Selected tag IDs for apply:', updatePayload.tagIds);
        } else {
          console.log('🏷️ [TAG UPDATE] No matching local tag IDs found for selected tags');
        }
      } else {
        console.log('🏷️ [TAG UPDATE] No selected tags to apply');
      }

      // Update scene with scraped values (including image, action codes, tags, groups, and GEVI URL)
      // Use originalImage (direct GEVI URL) for Stash, not the proxied URL
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(updatePayload)
      });

      const result = await response.json();
      if (result.success) {
        setShowScrapeReviewModal(false);

        if (typeof onSuccess === 'function') {
          await onSuccess();
        } else {
          window.location.reload();
        }
      } else {
        alert(`Failed to update scene: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error updating scene:', error);
      alert(`Failed to update scene: ${error.message}`);
    }
  };

  const handleApplyAndNext = async () => {
    const hasExistingPerformers = Array.isArray(data?.performers) && data.performers.some((entry) => {
      const performer = entry?.performer || entry;
      return Boolean(performer?.name || entry?.name);
    });

    const shouldApplyAndNext = !hasExistingPerformers && Array.isArray(scrapeData?.multiSourceResults) && scrapeData.multiSourceResults.length > 0;

    if (!shouldApplyAndNext) {
      await handleAcceptScrape();
      return;
    }

    await handleAcceptScrape({
      onSuccess: async () => {
        await handleScrapeAll();
      }
    });
  };

  const handleGroupMatchSelectionChange = (selectionKey, selectedGroupId) => {
    if (!selectionKey) return;
    setReviewGroupSelections((prev) => ({
      ...(prev || {}),
      [selectionKey]: selectedGroupId
    }));
  };

  const handleCreatePerformerFromParse = async (performerName) => {
    if (!performerName || !performerName.trim()) {
      alert('Performer name cannot be empty');
      return;
    }

    setCreatingPerformers(prev => new Set(prev).add(performerName));

    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/performers/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: performerName.trim(),
          aliases: []
        })
      });

      const result = await response.json();

      if (result.success) {
        const newPerformer = result.data.performer;
        
        // Update parseData to move performer from unmatched to matched
        setParseData(prev => ({
          ...prev,
          matched: {
            ...prev.matched,
            performers: [
              ...prev.matched.performers,
              {
                id: newPerformer.id,
                name: newPerformer.name,
                matchedVia: 'created',
                alternatives: []
              }
            ]
          },
          unmatched: {
            ...prev.unmatched,
            performers: prev.unmatched.performers.filter(p => {
              const pName = typeof p === 'string' ? p : p.name;
              return pName !== performerName;
            })
          }
        }));

        toast.success(`Performer "${performerName}" created`, {
          duration: 3000,
          position: 'bottom-right'
        });
      } else {
        toast.error(result.error || 'Failed to create performer', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error creating performer:', error);
      alert('Failed to create performer');
    } finally {
      setCreatingPerformers(prev => {
        const newSet = new Set(prev);
        newSet.delete(performerName);
        return newSet;
      });
    }
  };

  const handleCreatePerformer = async (performerName) => {
    if (!performerName || !performerName.trim()) {
      alert('Performer name cannot be empty');
      return;
    }

    setCreatingPerformers(prev => new Set(prev).add(performerName));

    try {
      console.log('👤 Creating performer:', performerName);
      
      // Find the scraped performer to get additional data (action code, URL, etc.)
      const scrapedPerformer = scrapeData.scraped.performers.find(
        sp => sp.name === performerName
      );
      
      // Create the performer with minimal data
      const createResponse = await fetch(`${config.apiBaseUrl}/api/stash/performers/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: performerName,
          url: scrapedPerformer?.url || null,
          aliases: [],
          gender: null,
          birthdate: null,
          ethnicity: null,
          country: null,
          eyeColor: null,
          hairColor: null,
          height: null,
          measurements: null,
          fakeTits: null,
          penisLength: null,
          circumcised: null,
          tattoos: null,
          piercings: null,
          careerLength: null,
          details: null
        })
      });

      const createResult = await createResponse.json();

      if (createResult.success) {
        const newPerformer = createResult.data.performer;
        
        // Find the action code for this performer if it exists
        const scrapedPerformer = scrapeData.scraped.performers.find(
          sp => sp.name === performerName
        );
        const actionCode = scrapedPerformer?.actionCode;

        // Update scrapeData to move performer from unmatched to matched
        setScrapeData(prev => ({
          ...prev,
          matched: {
            ...prev.matched,
            performers: [
              ...prev.matched.performers,
              {
                id: newPerformer.id,
                name: newPerformer.name,
                stashId: newPerformer.stashId,
                matchedVia: 'created',
                alternatives: [],
                originalName: performerName,
                actionCode: actionCode
              }
            ]
          },
          unmatched: {
            ...prev.unmatched,
            performers: prev.unmatched.performers.filter(p => {
              const pName = typeof p === 'string' ? p : p.name;
              return pName !== performerName;
            })
          }
        }));

        toast.success(`Performer "${performerName}" created`, {
          duration: 3000,
          position: 'bottom-right'
        });
      } else {
        toast.error(createResult.error || 'Failed to create performer', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error creating performer:', error);
      alert(`Failed to create performer: ${error.message}`);
    } finally {
      setCreatingPerformers(prev => {
        const newSet = new Set(prev);
        newSet.delete(performerName);
        return newSet;
      });
    }
  };

  const handleCreateTag = async (tagName) => {
    if (!tagName || !tagName.trim()) {
      alert('Tag name cannot be empty');
      return;
    }

    setCreatingTags(prev => new Set(prev).add(tagName));

    try {
      console.log('🏷️ Creating tag:', tagName);
      
      // Create the tag with minimal data
      const createResponse = await fetch(`${config.apiBaseUrl}/api/stash/tags/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: tagName,
          aliases: []
        })
      });

      const createResult = await createResponse.json();

      if (createResult.success) {
        const newTag = createResult.data.tag;
        const matchedTagEntry = { id: newTag.id, name: newTag.name, originalName: tagName };
        const removeFromUnmatched = (tags) =>
          (tags || []).filter((t) => (typeof t === 'string' ? t : t?.name) !== tagName);

        setScrapeData(prev => ({
          ...prev,
          matched: {
            ...prev.matched,
            tags: [...(prev.matched?.tags || []), matchedTagEntry]
          },
          unmatched: {
            ...prev.unmatched,
            tags: removeFromUnmatched(prev.unmatched?.tags)
          },
          // Also update selectedResults so the multi-source column view reflects the change
          selectedResults: (prev.selectedResults || []).map((sel) => ({
            ...sel,
            matched: {
              ...sel.matched,
              tags: [...(sel.matched?.tags || []), matchedTagEntry]
            },
            unmatched: {
              ...sel.unmatched,
              tags: removeFromUnmatched(sel.unmatched?.tags)
            }
          }))
        }));

        toast.success(`Tag "${tagName}" created`, {
          duration: 3000,
          position: 'bottom-right'
        });
      } else {
        toast.error(createResult.error || 'Failed to create tag', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error creating tag:', error);
      alert(`Failed to create tag: ${error.message}`);
    } finally {
      setCreatingTags(prev => {
        const newSet = new Set(prev);
        newSet.delete(tagName);
        return newSet;
      });
    }
  };

  const handleCreateNewMovieFromAebn = async (group) => {
    if (!group || !scrapeData?.scraped?.title) {
      alert('Cannot create movie: missing scraped title');
      return;
    }

    setIsCreatingMatched(true);

    try {
      // Get the scene number from the scraped movie data (AEBN provides this)
      const sceneNumber = scrapeData.scraped.movies?.[0]?.sceneNumber || null;
      
      console.log(`🎬 [Create New Movie] Scene number from AEBN: ${sceneNumber}`);
      
      // Create a simple group with just the scraped title and URL, and link scene with proper index
      const createResponse = await fetch(`${config.apiBaseUrl}/api/stash/groups/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: scrapeData.scraped.title,
          urls: [scrapeData.scraped.url || scrapeData.sourceUrl],
          sceneId: id,  // Link the current scene
          sceneIndex: sceneNumber  // Use the AEBN scene number
        })
      });

      const createResult = await createResponse.json();

      if (createResult.success) {
        const newGroupId = createResult.data.group.id;
        
        // Replace the original matched group with the new movie (don't keep the original match)
        setScrapeData(prev => ({
          ...prev,
          matched: {
            ...prev.matched,
            groups: [
              {
                id: newGroupId,
                name: scrapeData.scraped.title,
                matchedVia: 'created-from-aebn',
                url: scrapeData.scraped.url || scrapeData.sourceUrl,
                sceneNumber: sceneNumber  // Include scene number for proper indexing
              }
            ]
          }
        }));

        toast.success(`Movie "${scrapeData.scraped.title}" created and scene linked with index ${sceneNumber || 'auto'}`, {
          duration: 3000,
          position: 'bottom-right'
        });
      } else {
        toast.error(createResult.error || 'Failed to create movie', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error creating movie from AEBN:', error);
      alert('Failed to create movie');
    } finally {
      setIsCreatingMatched(false);
    }
  };

  const handleCreateGroup = async (group) => {
    if (!group || !group.name || !group.name.trim()) {
      alert('Group name cannot be empty');
      return;
    }

    const sourceResults = (scrapeData?.selectedResults || []).filter(
      entry => !group.sourceKey || (entry.sourceKey || entry.sourceName) === group.sourceKey
    );
    const movieCandidates = [
      ...(!group.sourceKey ? [scrapeData?.scraped] : []),
      ...sourceResults.map(entry => entry.scraped || entry.result || entry)
    ].flatMap(candidate => Array.isArray(candidate?.movies) ? candidate.movies : []);
    const matchingMovie = movieCandidates.find(movie => group.url && movie.url === group.url)
      || movieCandidates.find(movie => !group.url &&
        String(movie.name || movie.title || '').trim().toLowerCase()
          === String(group.originalName || group.name).trim().toLowerCase()
      );
    const providedMetadata = { ...matchingMovie, ...(group.metadata || {}) };
    const sourceMovieUrl = [
      ...(!group.sourceKey ? [scrapeData?.sourceUrl, scrapeData?.scraped?.url] : []),
      ...sourceResults.flatMap(entry => [
        entry.sourceUrl, entry.scraped?.url, entry.result?.url, entry.result?.sourceUrl
      ])
    ].find(url => /^https?:\/\/(?:www\.)?gayeroticvideoindex\.com\/video\/\d+(?:[/?#]|$)/i.test(url || ''));
    const movieUrl = providedMetadata.geviUrl || group.url || providedMetadata.url || sourceMovieUrl;

    // Check if this is an AEBN URL - use simple creation flow instead of fetching full details
    const isAebnUrl = group.url?.toLowerCase().includes('aebn.com');
    
    if (isAebnUrl) {
      console.log('🎬 Detected AEBN URL, using simple creation flow');
      setCreatingGroups(prev => new Set(prev).add(group.name));
      
      try {
        // For AEBN, just create with the name and URL (no need to fetch full details)
        const createResponse = await fetch(`${config.apiBaseUrl}/api/stash/groups/create`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            name: group.name,
            urls: [group.url]
          })
        });

        const createResult = await createResponse.json();

        if (createResult.success) {
          const newGroupId = createResult.data.group.id;
          
          // Update scrapeData to move from unmatched to matched
          setScrapeData(prev => ({
            ...prev,
            matched: {
              ...prev.matched,
              groups: [
                ...(prev.matched.groups || []),
                {
                  id: newGroupId,
                  name: group.name,
                  matchedVia: 'created',
                  url: group.url
                }
              ]
            },
            unmatched: {
              ...prev.unmatched,
              groups: prev.unmatched.groups?.filter(g => g.name !== group.name) || []
            },
            selectedResults: Array.isArray(prev?.selectedResults)
              ? prev.selectedResults.map((entry) => {
                  const entryKey = entry?.sourceKey || entry?.sourceName;
                  if (!group.sourceKey || entryKey !== group.sourceKey) return entry;

                  const existingMatched = Array.isArray(entry?.matched?.groups) ? entry.matched.groups : [];
                  const existingUnmatched = Array.isArray(entry?.unmatched?.groups) ? entry.unmatched.groups : [];

                  return {
                    ...entry,
                    matched: {
                      ...(entry.matched || {}),
                      groups: [
                        ...existingMatched,
                        {
                          id: newGroupId,
                          name: group.name,
                          matchedVia: 'created',
                          originalName: group.originalName || group.name,
                          url: group.url
                        }
                      ]
                    },
                    unmatched: {
                      ...(entry.unmatched || {}),
                      groups: existingUnmatched.filter((g) => {
                        const entryName = typeof g === 'string' ? g : g?.name;
                        return entryName !== (group.originalName || group.name);
                      })
                    }
                  };
                })
              : prev?.selectedResults
          }));

          toast.success(`Movie "${group.name}" created`, {
            duration: 3000,
            position: 'bottom-right'
          });
        } else {
          toast.error(createResult.error || 'Failed to create movie', {
            duration: 5000,
            position: 'bottom-right'
          });
        }
      } catch (error) {
        console.error('Error creating AEBN movie:', error);
        alert('Failed to create movie');
      } finally {
        setCreatingGroups(prev => {
          const newSet = new Set(prev);
          newSet.delete(group.name);
          return newSet;
        });
      }
      return; // Exit early for AEBN
    }

    setCreatingGroups(prev => new Set(prev).add(group.name));

    try {
      let movie = null;

      // For non-AEBN (GEVI), use provided scraped metadata when available, otherwise fetch full details
      if (providedMetadata && (providedMetadata.geviUrl || providedMetadata.front_image || providedMetadata.back_image || providedMetadata.studio || providedMetadata.synopsis)) {
        movie = {
          name: group.name,
          url: movieUrl,
          studio: providedMetadata.studio || null,
          date: providedMetadata.date || null,
          duration: providedMetadata.duration || null,
          director: providedMetadata.director || null,
          synopsis: providedMetadata.synopsis || null,
          front_image: providedMetadata.front_image || providedMetadata.image || null,
          back_image: providedMetadata.back_image || null
        };
        console.log('✅ Using provided scraped movie metadata for group creation:', movie);
      } else {
        if (!movieUrl) {
          throw new Error(`No movie URL was included in the scrape results for "${group.name}". Scrape the movie again before creating the group.`);
        }
        console.log('🎬 Fetching movie details from:', movieUrl);
        const movieResponse = await fetch(`${config.apiBaseUrl}/api/stash/gevi/movie`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: movieUrl })
        });

        const movieResult = await movieResponse.json();
        if (!movieResponse.ok || !movieResult.success || !movieResult.data?.movie) {
          throw new Error(`${movieResult.error || 'Failed to fetch movie details'} (${movieUrl}; HTTP ${movieResponse.status})`);
        }

        movie = movieResult.data.movie;
        console.log('✅ Movie details fetched:', movie);
      }

      // Extract studio name if it's an object
      let studioName = null;
      let studioId = null;
      if (movie.studio) {
        if (typeof movie.studio === 'object' && movie.studio.name) {
          studioName = movie.studio.name;
        } else if (typeof movie.studio === 'string') {
          studioName = movie.studio;
        }
      }

      // Try to match studio to existing studio in database via current matched studio first
      if (studioName && scrapeData.matched.studio) {
        const matchedStudioName = String(scrapeData.matched.studio.name || '').trim().toLowerCase();
        if (matchedStudioName && matchedStudioName === String(studioName).trim().toLowerCase()) {
          studioId = scrapeData.matched.studio.id;
        }
      }

      // If no studioId yet but we have a studio name, create the studio and use it
      if (!studioId && studioName) {
        try {
          const studioResponse = await fetch(`${config.apiBaseUrl}/api/stash/studios/create`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              name: studioName
            })
          });
          const studioResult = await studioResponse.json();
          if (studioResult.success) {
            studioId = studioResult.data?.studio?.id || null;
          }
        } catch (studioCreateError) {
          console.warn('⚠️ Could not auto-create studio for new movie:', studioCreateError.message);
        }
      }

      // Duration comes from GEVI scraper in seconds, convert to minutes for display
      let durationMinutes = null;
      if (movie.duration) {
        if (typeof movie.duration === 'number') {
          // Already in seconds from scraper, convert to minutes
          durationMinutes = Math.round(movie.duration / 60);
        } else if (typeof movie.duration === 'string') {
          // Handle string format "120:00" if ever provided
          const match = movie.duration.match(/^(\d+):/);
          if (match) {
            durationMinutes = parseInt(match[1]);
          }
        }
      }

      // Create the group
      const createResponse = await fetch(`${config.apiBaseUrl}/api/stash/groups/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: movie.name || group.name,
          aliases: null,
          duration: durationMinutes,
          date: movie.date,
          rating: null,
          director: movie.director,
          synopsis: movie.synopsis,
          studioId: studioId,
          front_image: movie.front_image,
          back_image: movie.back_image,
          url: movie.url,
          geviUrl: movie.url
        })
      });

      const createResult = await createResponse.json();

      if (createResult.success) {
        const newGroup = createResult.data.group;

        // Update scrapeData to move group from unmatched to matched
        setScrapeData(prev => {
          const current = prev || {};
          const matchedGroups = Array.isArray(current.matched?.groups) ? current.matched.groups : [];
          const unmatchedGroups = Array.isArray(current.unmatched?.groups) ? current.unmatched.groups : [];

          return {
            ...current,
            matched: {
              ...(current.matched || {}),
              groups: [
                ...matchedGroups,
                {
                  id: newGroup.id,
                  name: newGroup.name,
                  studio: newGroup.studio?.name || studioName,
                  date: newGroup.date,
                  matchedVia: 'created',
                  frontImage: newGroup.frontImage || movie.front_image || null,
                  backImage: newGroup.backImage || movie.back_image || null,
                  alternatives: [],
                  originalName: group.name,
                  url: group.url
                }
              ]
            },
            unmatched: {
              ...(current.unmatched || {}),
              groups: unmatchedGroups.filter((entry) => {
                const entryName = typeof entry === 'string' ? entry : entry?.name;
                return entryName !== group.name;
              })
            },
            selectedResults: Array.isArray(current?.selectedResults)
              ? current.selectedResults.map((entry) => {
                  const entryKey = entry?.sourceKey || entry?.sourceName;
                  if (!group.sourceKey || entryKey !== group.sourceKey) return entry;

                  const existingMatched = Array.isArray(entry?.matched?.groups) ? entry.matched.groups : [];
                  const existingUnmatched = Array.isArray(entry?.unmatched?.groups) ? entry.unmatched.groups : [];

                  return {
                    ...entry,
                    matched: {
                      ...(entry.matched || {}),
                      groups: [
                        ...existingMatched,
                        {
                          id: newGroup.id,
                          name: newGroup.name,
                          studio: newGroup.studio?.name || studioName,
                          date: newGroup.date,
                          matchedVia: 'created',
                          frontImage: newGroup.frontImage || movie.front_image || null,
                          backImage: newGroup.backImage || movie.back_image || null,
                          alternatives: [],
                          originalName: group.originalName || group.name,
                          url: group.url
                        }
                      ]
                    },
                    unmatched: {
                      ...(entry.unmatched || {}),
                      groups: existingUnmatched.filter((candidate) => {
                        const candidateName = typeof candidate === 'string' ? candidate : candidate?.name;
                        return candidateName !== (group.originalName || group.name);
                      })
                    }
                  };
                })
              : current?.selectedResults
          };
        });

        toast.success(`Group "${movie.name || group.name}" created`, {
          duration: 3000,
          position: 'bottom-right'
        });
      } else {
        toast.error(createResult.error || 'Failed to create group', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error creating group:', error);
      alert(`Failed to create group: ${error.message}`);
    } finally {
      setCreatingGroups(prev => {
        const newSet = new Set(prev);
        newSet.delete(group.name);
        return newSet;
      });
    }
  };

  const handleRemovePerformer = async (performerId, performerName) => {
    if (!window.confirm(`Remove ${performerName} from this scene?`)) {
      return;
    }

    try {
      const response = await fetch(
        `${config.apiBaseUrl}/api/stash/scenes/${id}/performers/${performerId}`,
        {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json'
          }
        }
      );

      if (!response.ok) {
        throw new Error(`Failed to remove performer: ${response.statusText}`);
      }

      const result = await response.json();
      
      // Update local state with the returned scene data
      setData(prevData => ({
        ...prevData,
        performers: result.data.performers
      }));

      toast.success(`${performerName} removed from scene`, {
        duration: 3000,
        position: 'bottom-right'
      });
    } catch (error) {
      console.error('Error removing performer:', error);
      toast.error(`Failed to remove performer: ${error.message}`, {
        duration: 5000,
        position: 'bottom-right'
      });
    }
  };

  const handleSwapPerformer = (performer) => {
    setPerformerToSwap(performer);
    setShowSwapModal(true);
  };

  const handleSwapComplete = (result) => {
    console.log('✅ Swap complete:', result);
    
    // Update local state with the updated scene data
    if (result.scene) {
      setData(prevData => ({
        ...prevData,
        performers: result.scene.performers
      }));
    }

    // Show success message
    alert(`Performer swapped successfully!\n${result.swap.oldPerformer.name} → ${result.swap.newPerformer.name}\n\nTransferred ${result.swap.transferredTags.length} tags`);
  };

  // Handle toggling performer selection
  const handleTogglePerformerSelection = (performerId) => {
    console.log('🔄 Toggling performer selection:', performerId);
    setSelectedPerformers(prev => {
      const newSelection = new Set(prev);
      if (newSelection.has(performerId)) {
        console.log('  ❌ Removing from selection');
        newSelection.delete(performerId);
      } else {
        console.log('  ✅ Adding to selection');
        newSelection.add(performerId);
      }
      console.log('  📊 New selection size:', newSelection.size);
      return newSelection;
    });
  };

  // Handle merge success
  const handleMergeSuccess = (result) => {
    console.log('✅ Merge successful:', result);
    // Reset selection state
    setSelectedPerformers(new Set());
    setPerformerSelectionMode(false);
    setShowMergeModal(false);
    // Reload scene data
    window.location.reload();
  };

  const handleSaveGeviUrl = async () => {
    if (!geviUrlInput.trim()) {
      alert('Please enter a GEVI URL');
      return;
    }

    // Basic validation for GEVI URL format
    if (!geviUrlInput.includes('gayeroticvideoindex.com')) {
      if (!confirm('This doesn\'t look like a GEVI URL. Save anyway?')) {
        return;
      }
    }

    setIsSavingGeviUrl(true);

    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          geviUrl: geviUrlInput
        })
      });

      const result = await response.json();
      
      if (result.success) {
        setData(prevData => ({
          ...prevData,
          geviUrl: geviUrlInput
        }));
        setShowGeviUrlModal(false);
        toast.success('GEVI URL saved successfully', {
          duration: 3000,
          position: 'bottom-right'
        });
      } else {
        toast.error(result.error || 'Failed to save GEVI URL', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error saving GEVI URL:', error);
      alert('Failed to save GEVI URL');
    } finally {
      setIsSavingGeviUrl(false);
    }
  };

  const handleAcceptParse = async () => {
    try {
      console.log('📋 handleAcceptParse - editedPerformers:', editedPerformers);
      
      // Collect matched performer IDs based on edited performer names
      const performerIds = editedPerformers
        .map((editedName, idx) => {
          const normalizedEditedName = editedName.toLowerCase().replace(/\s+/g, '');
          console.log(`   Processing performer ${idx}: "${editedName}" (normalized: "${normalizedEditedName}")`);
          
          // First check if it's a direct match (primary performer)
          const directMatch = parseData.matched.performers.find(p => {
            const normalizedPName = p.name.toLowerCase().replace(/\s+/g, '');
            return normalizedPName === normalizedEditedName;
          });
          
          if (directMatch) {
            console.log(`   ✓ Direct match found: ${directMatch.name} (ID: ${directMatch.id})`);
            return directMatch.id;
          }
          
          // Check if it's an alternative of any matched performer
          for (const performer of parseData.matched.performers) {
            if (performer.alternatives && performer.alternatives.length > 0) {
              const alternative = performer.alternatives.find(alt => {
                const normalizedAltName = alt.name.toLowerCase().replace(/\s+/g, '');
                return normalizedAltName === normalizedEditedName;
              });
              
              if (alternative) {
                console.log(`   ✓ Alternative found: ${alternative.name} (ID: ${alternative.id}) - Primary was: ${performer.name}`);
                // Return the alternative's ID, not the primary performer's ID
                return alternative.id;
              }
            }
          }
          
          // Check if matched via alias
          const aliasMatch = parseData.matched.performers.find(p => {
            if (p.matchedAlias) {
              const normalizedAlias = p.matchedAlias.toLowerCase().replace(/\s+/g, '');
              return normalizedAlias === normalizedEditedName;
            }
            return false;
          });
          
          if (aliasMatch) {
            console.log(`   ✓ Alias match found: ${aliasMatch.name} (ID: ${aliasMatch.id})`);
            return aliasMatch.id;
          }
          
          console.log(`   ✗ No match found for "${editedName}"`);
          return null;
        })
        .filter(id => id !== null);

      console.log('📋 Final performer IDs to add:', performerIds);

      // Determine studio ID if matched
      const studioId = parseData.matched.studio ? parseData.matched.studio.id : null;

      // Build update payload - only include studio if one was parsed
      const updatePayload = {
        title: editedTitle,
        performerIds: performerIds
      };

      // Only update studio if one was actually parsed from the filename
      if (parseData.parsed.studio) {
        updatePayload.studio = editedStudio;
        updatePayload.studioId = studioId;
      }

      // Update scene with edited values
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(updatePayload)
      });

      const result = await response.json();
      if (result.success) {
        setShowParseModal(false);
        window.location.reload();
      } else {
        alert(`Failed to update scene: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error updating scene:', error);
      alert('Failed to update scene');
    }
  };

  const closePerformerChoice = () => {
    setShowPerformerChoice(false);
    setClickedPerformer(null);
  };

  const closePerformerOverlay = () => {
    setSelectedPerformer(null);
  };

  const handleDeleteScene = async () => {
    setIsDeleting(true);
    
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`, {
        method: 'DELETE'
      });

      const result = await response.json();
      
      if (result.success) {
        toast.success('Scene deleted successfully', {
          duration: 3000,
          position: 'bottom-right'
        });
        // Navigate back with preserved filters/sorting
        const backPath = returnTo ? `/media/stash/scenes?${returnTo}` : '/media/stash/scenes';
        navigate(backPath);
      } else {
        toast.error(result.error || 'Failed to delete scene', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error deleting scene:', error);
      toast.error('Failed to delete scene', {
        duration: 5000,
        position: 'bottom-right'
      });
    } finally {
      setIsDeleting(false);
      setShowDeleteModal(false);
    }
  };

  const handleSyncFromStash = async () => {
    if (!window.confirm('Sync this scene from Stash? This will update the local database with current Stash data.')) {
      return;
    }

    setIsSyncing(true);
    
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/sync`, {
        method: 'POST'
      });

      const result = await response.json();
      
      if (result.success) {
        toast.success('Scene synced successfully from Stash', {
          duration: 3000,
          position: 'bottom-right'
        });
        // Reload the page to show updated data
        window.location.reload();
      } else {
        toast.error(result.error || 'Failed to sync scene', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error syncing scene:', error);
      alert('Failed to sync scene from Stash');
    } finally {
      setIsSyncing(false);
    }
  };

  // Open URL editor modal
  const handleOpenUrlEditor = () => {
    try {
      const urls = data.episodeUrls ? 
        (typeof data.episodeUrls === 'string' ? JSON.parse(data.episodeUrls) : data.episodeUrls) : [];
      setEditingUrls(Array.isArray(urls) ? urls.map(entry => typeof entry === 'string' ? entry : entry.url) : []);
    } catch (e) {
      console.error('Error parsing episodeUrls:', e);
      setEditingUrls([]);
    }
    setShowUrlEditorModal(true);
  };

  // Add new URL to the list
  const handleAddUrl = () => {
    setEditingUrls([...editingUrls, '']);
  };

  // Update URL at specific index
  const handleUpdateUrl = (index, value) => {
    const newUrls = [...editingUrls];
    newUrls[index] = value;
    setEditingUrls(newUrls);
  };

  // Remove URL at specific index
  const handleRemoveUrl = (index) => {
    const newUrls = editingUrls.filter((_, i) => i !== index);
    setEditingUrls(newUrls);
  };

  // Save URLs to database and Stash
  const handleSaveUrls = async () => {
    setIsSavingUrls(true);
    
    try {
      // Filter out empty URLs
      const validUrls = editingUrls.map(url => url.trim()).filter(Boolean);
      
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/episode-urls`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          episodeUrls: validUrls
        })
      });

      const result = await response.json();
      
      if (response.ok && result.success) {
        // Update local state
        setData(prevData => ({
          ...prevData,
          episodeUrls: result.data.episodeUrls
        }));
        setShowUrlEditorModal(false);
        toast.success('URLs saved successfully', {
          duration: 3000,
          position: 'bottom-right'
        });
      } else {
        toast.error(result.error || 'Failed to save URLs', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error saving URLs:', error);
      toast.error(error.message || 'Failed to save URLs', {
        duration: 5000,
        position: 'bottom-right'
      });
    } finally {
      setIsSavingUrls(false);
    }
  };

  const handleOpenStudioEditor = async () => {
    setShowStudioEditorModal(true);
    setSelectedStudioId(data?.studio?.id || null);
    setStudioSearchQuery('');
    
    // Fetch all available studios (no pagination limit)
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/studios?perPage=999999`);
      const result = await response.json();
      if (result.success) {
        setAvailableStudios(result.data || []);
      }
    } catch (error) {
      console.error('Error fetching studios:', error);
    }
  };

  const handleUpdateStudio = async () => {
    if (!selectedStudioId) {
      alert('Please select a studio');
      return;
    }

    setIsUpdatingStudio(true);
    
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/studio`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          studioId: selectedStudioId
        })
      });

      const result = await response.json();
      
      if (result.success) {
        // Refresh scene data
        const sceneResponse = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`);
        const sceneData = await sceneResponse.json();
        setData(sceneData);
        setShowStudioEditorModal(false);
        toast.success('Studio updated successfully', {
          duration: 3000,
          position: 'bottom-right'
        });
      } else {
        toast.error(result.error || 'Failed to update studio', {
          duration: 5000,
          position: 'bottom-right'
        });
      }
    } catch (error) {
      console.error('Error updating studio:', error);
      toast.error('Failed to update studio', {
        duration: 5000,
        position: 'bottom-right'
      });
    } finally {
      setIsUpdatingStudio(false);
    }
  };

  const handleRemoveStudio = async () => {
    if (!confirm('Remove studio from this scene?')) {
      return;
    }

    setIsUpdatingStudio(true);
    
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}/studio`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          studioId: null
        })
      });

      const result = await response.json();
      
      if (result.success) {
        // Refresh scene data
        const sceneResponse = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`);
        const sceneData = await sceneResponse.json();
        setData(sceneData);
        setShowStudioEditorModal(false);
        alert('✅ Studio removed successfully!');
      } else {
        alert(`Failed to remove studio: ${result.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error removing studio:', error);
      alert('Failed to remove studio');
    } finally {
      setIsUpdatingStudio(false);
    }
  };

  if (loading) {
    return (
      <div className="page pad scene-detail">
        <div className="loading-state">
          <div className="spinner"></div>
          <p>Loading scene details...</p>
        </div>
      </div>
    );
  }
  
  if (error) {
    return (
      <div className="page pad scene-detail">
        <div className="error-state">
          <p>❌ Error: {error}</p>
          <Link to="/media/stash/scenes" className="btn">← Back to Scenes</Link>
        </div>
      </div>
    );
  }
  
  if (!data) return null;

  return (
    <div className="page pad scene-detail">
      <div className="breadcrumb">
        <Link to="/media/stash">Stash</Link>
        <span> → </span>
        <Link to="/media/stash/scenes">Scenes</Link>
        <span> → </span>
        <span>{getSceneDisplayTitle(data)}</span>
      </div>

      {/* Hero Section with Image */}
      <div className="scene-detail-hero">
        <div className="scene-hero-image">
          <img
            src={getSceneImageUrl(data)}
            alt={getSceneDisplayTitle(data)}
            onError={(e) => {
              e.target.src = '/placeholder-scene.jpg';
            }}
          />
          {data.duration && (
            <div className="duration-badge-large">
              ⏱️ {formatDuration(data.duration)}
            </div>
          )}
          {data.o_counter > 0 && (
            <div className="play-count-badge-large">
              ▶️ {data.o_counter} plays
            </div>
          )}
        </div>
        
        <div className="scene-hero-info">
          <h1 className="scene-title">🎬 {getSceneDisplayTitle(data)}</h1>
          
          {data.path && (
            <>
              <button 
                onClick={handleParseFilename}
                className="parse-filename-button"
                title="Parse filename to extract studio, performers, and title"
              >
                🔍 Parse Filename
              </button>

              <button
                onClick={handleScrapeAll}
                className="scrape-all-button"
                title="Run the multi-source scrape workflow and review the best options from each source"
              >
                🧠 Scrape All
              </button>

              <button 
                onClick={() => {
                  setShowScrapeModal(true);
                  setSelectedScraper(null); // GEVI scraper
                  // Auto-populate with previously saved GEVI URL if available
                  setScrapeUrl(data?.geviUrl || '');
                }}
                className="scrape-gevi-button"
                title="Scrape metadata from GEVI"
              >
                🌐 Scrape GEVI
              </button>

              {scraperHasResults && (
                <button
                  onClick={handleSearchScraper}
                  className="search-scraper-button"
                  title="Show GHeaven scraper results for this filename"
                >
                  🔎 Search Scraper
                </button>
              )}
            </>
          )}

          {/* Dynamic scraper buttons based on available scrapers */}
          {availableScrapers.map((scraper, index) => {
            // Check if this is a stash-box scraper
            const isStashBox = scraper.isStashBox || scraper.type === 'stash-box';
            
            // Extract domain from URL for display (only for YAML scrapers)
            let urlDisplay = '';
            if (!isStashBox && scraper.url) {
              try {
                const urlObj = new URL(scraper.url);
                urlDisplay = urlObj.hostname.replace('www.', '');
              } catch (e) {
                urlDisplay = scraper.url;
              }
            }
            
            // Determine button style and icon based on scraper type
            const isStashNative = scraper.isStashNative || scraper.type === 'StashNativeScraperService';
            
            let buttonStyle, icon, typeLabel;
            
            if (isStashBox) {
              // Stash-box scrapers - blue/cyan color
              buttonStyle = { background: '#06b6d4', borderLeft: '4px solid #22d3ee' };
              icon = '📦';
              typeLabel = ' (Stash-Box)';
            } else if (isStashNative) {
              // Stash native scrapers - purple
              buttonStyle = { background: '#8b5cf6', borderLeft: '4px solid #a78bfa' };
              icon = '⚡';
              typeLabel = ' (Stash)';
            } else {
              // Custom scrapers - green
              buttonStyle = { background: '#10b981' };
              icon = '🌐';
              typeLabel = '';
            }
            
            return (
              <button
                key={`${scraper.name}-${index}`}
                onClick={() => {
                  if (isStashBox) {
                    // Check if stash-box is configured
                    if (scraper.configured === false) {
                      alert('Stash-Box is not configured in your Stash instance.\n\nTo use Stash-Box scrapers:\n1. Open Stash Settings\n2. Go to Metadata Providers → Stash-Box\n3. Add a Stash-Box endpoint (e.g., https://stashdb.org/graphql)\n4. Save and return here to use the scraper');
                      return;
                    }
                    // For stash-box, show search options modal with auto-populated data
                    setSelectedStashBoxScraper(scraper);
                    setStashBoxSearchType('fragment'); // Default to fragment scraping
                    // Don't pre-populate - let it populate when user selects search type
                    setStashBoxSearchQuery('');
                    setShowStashBoxSearchModal(true);
                  } else {
                    setShowScrapeModal(true);
                    setSelectedScraper(scraper);
                    setScrapeUrl(scraper.url || '');
                  }
                }}
                className="scrape-gevi-button"
                title={
                  isStashBox 
                    ? `Fragment scrape from ${scraper.name}` 
                    : `Scrape metadata from ${scraper.url}${isStashNative ? ' using Stash native scraper' : ''}`
                }
                style={buttonStyle}
              >
                {icon} Scrape {scraper.siteName}{typeLabel}
                {!isStashBox && availableScrapers.filter(s => s.siteName === scraper.siteName).length > 1 && (
                  <span style={{ fontSize: '11px', opacity: 0.8, marginLeft: '4px' }}>
                    ({urlDisplay})
                  </span>
                )}
              </button>
            );
          })}

          <button 
            onClick={() => {
              setGeviUrlInput(data?.geviUrl || '');
              setShowGeviUrlModal(true);
            }}
            className="set-gevi-url-button"
            title={data?.geviUrl ? "Update GEVI URL" : "Set GEVI URL"}
          >
            {data?.geviUrl ? '🔗 Update GEVI URL' : '🔗 Set GEVI URL'}
          </button>

          {stashUrl ? (
            <a
              href={`${stashUrl}/scenes/${data.id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="view-in-stash-button"
              title="View scene in Stash"
            >
              🎭 View in Stash
            </a>
          ) : (
            <button
              onClick={() => alert('Stash URL not configured. Please configure it in Settings.')}
              className="view-in-stash-button"
              title="Stash URL not configured"
            >
              🎭 View in Stash
            </button>
          )}

          <button
            onClick={handleSyncFromStash}
            className="sync-stash-button"
            title="Sync this scene from Stash"
            disabled={isSyncing}
            style={{
              background: isSyncing ? '#9ca3af' : '#10b981',
              cursor: isSyncing ? 'not-allowed' : 'pointer'
            }}
          >
            {isSyncing ? '⏳ Syncing...' : '🔄 Sync from Stash'}
          </button>

          <button
            onClick={() => setShowDeleteModal(true)}
            className="delete-scene-button"
            title="Delete scene from database and Stash"
          >
            🗑️ Delete Scene
          </button>
          
          <div className="scene-meta-badges">
            {data.date && (
              <div className="meta-badge">
                <span className="badge-icon">📅</span>
                <span>{formatDate(data.date)}</span>
              </div>
            )}
            {data.studio && (
              <div className="meta-badge" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="badge-icon">🏢</span>
                {typeof data.studio === 'object' && data.studio.id ? (
                  <Link 
                    to={`/stash/studios/${data.studio.id}`}
                    style={{ color: '#667eea', textDecoration: 'none' }}
                    onMouseOver={(e) => e.target.style.textDecoration = 'underline'}
                    onMouseOut={(e) => e.target.style.textDecoration = 'none'}
                  >
                    {data.studio.name}
                  </Link>
                ) : (
                  <span>{typeof data.studio === 'string' ? data.studio : data.studio?.name}</span>
                )}
                <button
                  onClick={handleOpenStudioEditor}
                  style={{
                    padding: '2px 6px',
                    fontSize: '12px',
                    background: '#3b82f6',
                    color: 'white',
                    border: 'none',
                    borderRadius: '3px',
                    cursor: 'pointer',
                    marginLeft: 'auto'
                  }}
                  title="Edit studio"
                >
                  ✏️
                </button>
              </div>
            )}
            {!data.studio && (
              <div className="meta-badge" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="badge-icon">🏢</span>
                <span style={{ color: '#9ca3af', fontStyle: 'italic' }}>No studio</span>
                <button
                  onClick={handleOpenStudioEditor}
                  style={{
                    padding: '2px 6px',
                    fontSize: '12px',
                    background: '#3b82f6',
                    color: 'white',
                    border: 'none',
                    borderRadius: '3px',
                    cursor: 'pointer',
                    marginLeft: 'auto'
                  }}
                  title="Add studio"
                >
                  ➕
                </button>
              </div>
            )}
            {data.geviUrl && (
              <div className="meta-badge">
                <span className="badge-icon">🌐</span>
                <a 
                  href={data.geviUrl} 
                  target="_blank" 
                  rel="noopener noreferrer"
                  style={{ color: 'inherit', textDecoration: 'none' }}
                  title="View on GEVI"
                >
                  GEVI
                </a>
              </div>
            )}
            {clipAggregateRating !== null && clipCount > 0 && (
              <div className="meta-badge rating" title={`Average rating from ${clipCount} clip${clipCount !== 1 ? 's' : ''}`}>
                <span className="badge-icon">⭐</span>
                <span>{clipAggregateRating.toFixed(1)}/5</span>
              </div>
            )}
            {data.code && (
              <div className="meta-badge">
                <span className="badge-icon">🔖</span>
                <span>{data.code}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Content Grid */}
      <div className="scene-detail-content">
        {/* Details Section */}
        {data.details && (
          <div className="card scene-details-card">
            <h3>📝 Details</h3>
            <p className="scene-description">{data.details}</p>
          </div>
        )}

        {/* Episode URLs Section */}
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
            <h3 style={{ margin: 0 }}>
              🔗 Episode URLs {data.episodeUrls && (() => {
                try {
                  const urls = typeof data.episodeUrls === 'string' ? JSON.parse(data.episodeUrls) : data.episodeUrls;
                  return Array.isArray(urls) ? `(${urls.length})` : '(0)';
                } catch (e) {
                  return '(0)';
                }
              })()}
            </h3>
            <button
              onClick={handleOpenUrlEditor}
              style={{
                padding: '6px 12px',
                background: '#6366f1',
                color: 'white',
                border: 'none',
                borderRadius: '4px',
                cursor: 'pointer',
                fontSize: '13px',
                fontWeight: '500'
              }}
            >
              ✏️ Edit URLs
            </button>
          </div>
          
          {data.episodeUrls && (() => {
            try {
              const urls = typeof data.episodeUrls === 'string' ? JSON.parse(data.episodeUrls) : data.episodeUrls;
              if (Array.isArray(urls) && urls.length > 0) {
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {urls.map((urlItem, index) => {
                      // Handle both string format and {url, label} object format
                      const urlString = typeof urlItem === 'string' ? urlItem : urlItem?.url;
                      const label = typeof urlItem === 'object' && urlItem?.label ? urlItem.label : null;
                      
                      return (
                        <div key={index} style={{ 
                          display: 'flex', 
                          alignItems: 'center', 
                          gap: '8px',
                          padding: '8px',
                          background: '#f9fafb',
                          borderRadius: '4px'
                        }}>
                          <span style={{ 
                            fontSize: '13px', 
                            color: '#6b7280',
                            fontFamily: 'monospace',
                            flex: 1,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}>
                            {label ? `${label}: ${urlString}` : urlString}
                          </span>
                          <a
                            href={urlString}
                            target="_blank"
                            rel="noopener noreferrer"
                          style={{
                            padding: '4px 12px',
                            background: '#6366f1',
                            color: 'white',
                            borderRadius: '4px',
                            textDecoration: 'none',
                            fontSize: '12px',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          Open
                        </a>
                      </div>
                      );
                    })}
                  </div>
                );
              } else {
                return (
                  <p style={{ color: '#6b7280', fontSize: '14px', fontStyle: 'italic' }}>
                    No URLs added yet. Click "Edit URLs" to add some.
                  </p>
                );
              }
            } catch (e) {
              console.error('Error parsing episodeUrls:', e);
              return (
                <p style={{ color: '#ef4444', fontSize: '14px' }}>
                  Error loading URLs
                </p>
              );
            }
          })()}
        </div>

        {/* Performers Section */}
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
            <h3 style={{ margin: 0 }}>👥 Performers ({data.performers?.length || 0})</h3>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                onClick={() => setShowAddPerformerModal(true)}
                style={{
                  padding: '6px 12px',
                  background: '#10b981',
                  color: 'white',
                  border: 'none',
                  borderRadius: '6px',
                  fontSize: '14px',
                  fontWeight: '500',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                ➕ Add Performer
              </button>
              {data.performers?.length > 0 && (
                <>
                  {selectedPerformers.size > 1 && (
                    <button
                      onClick={() => setShowMergeModal(true)}
                      style={{
                        padding: '6px 12px',
                        background: '#f59e0b',
                        color: 'white',
                        border: 'none',
                        borderRadius: '6px',
                        fontSize: '14px',
                        fontWeight: '500',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px'
                      }}
                    >
                      🔀 Merge {selectedPerformers.size} Performers
                    </button>
                  )}
                  <button
                    onClick={() => {
                      console.log('🔘 Selection mode toggled. Current:', performerSelectionMode, '→ New:', !performerSelectionMode);
                      setPerformerSelectionMode(!performerSelectionMode);
                      if (performerSelectionMode) {
                        setSelectedPerformers(new Set());
                        console.log('  🗑️ Cleared selections');
                      }
                    }}
                    style={{
                      padding: '6px 12px',
                      background: performerSelectionMode ? '#ef4444' : '#6366f1',
                      color: 'white',
                      border: 'none',
                      borderRadius: '6px',
                      fontSize: '14px',
                      fontWeight: '500',
                      cursor: 'pointer'
                    }}
                  >
                    {performerSelectionMode ? '✕ Cancel' : '☑ Select'}
                  </button>
                </>
              )}
            </div>
          </div>
          
          {data.performers && data.performers.length > 0 ? (
            <div className="performers-grid">
              {data.performers.map(performer => {
                const performerData = performer.performer || performer;
                const isHovering = hoveringPerformer === performerData.id;
                const isSelected = selectedPerformers.has(performerData.id);
                return (
                  <div
                    key={performerData.id}
                    className="performer-thumbnail-card"
                    style={{ position: 'relative' }}
                    onMouseEnter={() => setHoveringPerformer(performerData.id)}
                    onMouseLeave={() => setHoveringPerformer(null)}
                  >
                    {performerSelectionMode && (
                      <PerformerCheckboxOverlay
                        performerId={performerData.id}
                        isSelected={isSelected}
                        onToggle={handleTogglePerformerSelection}
                      />
                    )}
                    <button
                      className="performer-swap-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSwapPerformer(performerData);
                      }}
                      title={`Swap ${performerData.name}`}
                      style={{
                        position: 'absolute',
                        top: '4px',
                        right: '32px',
                        background: 'rgba(59, 130, 246, 0.9)',
                        color: 'white',
                        border: 'none',
                        borderRadius: '4px',
                        width: '24px',
                        height: '24px',
                        display: isHovering ? 'flex' : 'none',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                        fontSize: '14px',
                        fontWeight: 'bold',
                        zIndex: 10,
                        transition: 'all 0.2s'
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = 'rgba(37, 99, 235, 1)';
                        e.currentTarget.style.transform = 'scale(1.1)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'rgba(59, 130, 246, 0.9)';
                        e.currentTarget.style.transform = 'scale(1)';
                      }}
                    >
                      🔄
                    </button>
                    <button
                      className="performer-delete-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemovePerformer(performerData.id, performerData.name);
                      }}
                      title={`Remove ${performerData.name} from scene`}
                      style={{
                        position: 'absolute',
                        top: '4px',
                        right: '4px',
                        background: 'rgba(239, 68, 68, 0.9)',
                        color: 'white',
                        border: 'none',
                        borderRadius: '4px',
                        width: '24px',
                        height: '24px',
                        display: isHovering ? 'flex' : 'none',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                        fontSize: '14px',
                        fontWeight: 'bold',
                        zIndex: 10,
                        transition: 'all 0.2s'
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = 'rgba(220, 38, 38, 1)';
                        e.currentTarget.style.transform = 'scale(1.1)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'rgba(239, 68, 68, 0.9)';
                        e.currentTarget.style.transform = 'scale(1)';
                      }}
                    >
                      ×
                    </button>
                    <div
                      className="clickable"
                      onClick={(e) => {
                        if (!performerSelectionMode) {
                          handlePerformerClick(e, performer);
                        }
                      }}
                      style={{ 
                        cursor: performerSelectionMode ? 'default' : 'pointer', 
                        width: '100%', 
                        height: '100%',
                        pointerEvents: performerSelectionMode ? 'none' : 'auto'
                      }}
                    >
                      {performerData.image ? (
                        <div className="performer-thumbnail-image">
                          <img src={performerData.image} alt={performerData.name} />
                        </div>
                      ) : (
                        <div className="performer-thumbnail-placeholder">
                          👤
                        </div>
                      )}
                      <div className="performer-thumbnail-name">
                        <div className="title">{performerData.name}</div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{
              padding: '40px',
              textAlign: 'center',
              color: '#666',
              background: '#f9f9f9',
              borderRadius: '8px'
            }}>
              <div style={{ fontSize: '48px', marginBottom: '16px' }}>👥</div>
              <div style={{ fontSize: '16px', marginBottom: '8px', fontWeight: '500' }}>
                No performers in this scene
              </div>
              <div style={{ fontSize: '14px', color: '#999' }}>
                Click "Add Performer" above to add performers to this scene
              </div>
            </div>
          )}
        </div>

        {/* Groups Section */}
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <h3 style={{ margin: 0 }}>🎬 Groups / Movies ({data.groups?.length || 0})</h3>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button
                onClick={() => setShowCreateGroupModal(true)}
                variant="secondary"
                size="sm"
              >
                ➕ New Group
              </Button>
              <Button
                onClick={() => setShowGroupSearchModal(true)}
                variant="primary"
                size="sm"
              >
                + Add Group/Movie
              </Button>
            </div>
          </div>
          {data.groups && data.groups.length > 0 ? (
            <>
              <p className="text-sm text-gray-600 mb-3">
                This scene appears in the following groups/movies
              </p>
              <div className="groups-list">
                {data.groups
                  .sort((a, b) => a.sceneIndex - b.sceneIndex)
                  .map((groupWrapper) => {
                    const group = groupWrapper.group;
                    return (
                      <Link
                        key={group.id}
                        to={`/media/stash/groups/${group.id}`}
                        className="group-item"
                      >
                        <div className="group-item-content">
                          {group.front_image && (
                            <div className="group-thumbnail">
                              <img src={group.front_image} alt={group.name} />
                            </div>
                          )}
                          <div className="group-info">
                            <div className="group-title">
                              <span className="scene-number">#{groupWrapper.sceneIndex || '?'}</span>
                              <span className="group-name">{group.name}</span>
                            </div>
                            <div className="group-meta">
                              {group.studio && (
                                <span className="group-studio">🏢 {group.studio.name}</span>
                              )}
                              {group.date && (
                                <span className="group-date">📅 {group.date}</span>
                              )}
                              {group.director && (
                                <span className="group-director">🎬 {group.director}</span>
                              )}
                              {group.duration && (
                                <span className="group-duration">⏱️ {formatDuration(group.duration)}</span>
                              )}
                            </div>
                          </div>
                        </div>
                      </Link>
                    );
                  })}
              </div>
            </>
          ) : (
            <p className="text-sm text-gray-500 italic">
              No groups/movies assigned. Click "Add Group/Movie" to add this scene to a group.
            </p>
          )}
        </div>

        {/* Tags Section - Merged scene + performer tags */}
        {mergedTags.length > 0 && (
          <div className="card">
            <h3>🏷️ Tags ({mergedTags.length})</h3>
            <p className="text-sm text-gray-600 mb-3">
              Scene tags and tags from performers in this scene
            </p>
            <div className="tags-grid-detailed">
              {mergedTags.map(tag => (
                <div key={tag.id} className="tag-detail-item">
                  <Link
                    to={`/media/stash/tags/${tag.id}`}
                    className="tag-name-link"
                  >
                    {tag.name}
                  </Link>
                  <div className="tag-meta">
                    {tag.isSceneTag && tag.performers.length === 0 && (
                      <span className="tag-badge scene-only">Scene</span>
                    )}
                    {!tag.isSceneTag && tag.performers.length > 0 && (
                      <span className="tag-badge performer-only">
                        From {tag.performers.length} performer{tag.performers.length > 1 ? 's' : ''}
                      </span>
                    )}
                    {tag.isSceneTag && tag.performers.length > 0 && (
                      <span className="tag-badge scene-and-performer">
                        Scene + {tag.performers.length} performer{tag.performers.length > 1 ? 's' : ''}
                      </span>
                    )}
                  </div>
                  {tag.performers.length > 0 && (
                    <div className="tag-performers-list">
                      {tag.performers.map(performer => (
                        <Link
                          key={performer.id}
                          to={`/media/stash/performers/${performer.id}`}
                          className="tag-performer-link"
                        >
                          {performer.name}
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Additional Info */}
        <div className="card">
          <h3>ℹ️ Additional Information</h3>
          <div className="info-grid-2col">
            {data.director && (
              <div className="info-row">
                <span className="info-label">Director:</span>
                <span className="info-value">{data.director}</span>
              </div>
            )}
            {data.organized !== undefined && (
              <div className="info-row">
                <span className="info-label">Organized:</span>
                <span className="info-value">{data.organized ? '✅ Yes' : '❌ No'}</span>
              </div>
            )}
            {(
              <div className="info-row">
                <span className="info-label">Identification:</span>
                <span className="info-value">
                  <select
                    value={data.identification || ''}
                    onChange={async (e) => {
                      const newValue = e.target.value || null;
                      try {
                        const response = await fetch(`${config.apiBaseUrl}/api/stash/scenes/${id}`, {
                          method: 'PUT',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ identification: newValue })
                        });
                        const result = await response.json();
                        if (result.success && result.data) {
                          // Use the actual database value from the response
                          setData(prev => ({ ...prev, identification: result.data.identification }));
                        } else {
                          console.error('Failed to update identification:', result.error);
                        }
                      } catch (error) {
                        console.error('Error updating identification:', error);
                      }
                    }}
                    style={{
                      padding: '4px 8px',
                      borderRadius: '4px',
                      border: '1px solid #cbd5e0',
                      backgroundColor: 'white',
                      cursor: 'pointer'
                    }}
                  >
                    <option value="">None</option>
                    <option value="Not Identified">Not Identified</option>
                    <option value="Identified">Identified</option>
                    <option value="Identified and Scraped">Identified and Scraped</option>
                  </select>
                </span>
              </div>
            )}
            {data.playCount !== undefined && data.playCount > 0 && (
              <div className="info-row">
                <span className="info-label">Total Plays:</span>
                <span className="info-value">{data.playCount}</span>
              </div>
            )}
            {data.lastPlayedAt && (
              <div className="info-row">
                <span className="info-label">Last Played:</span>
                <span className="info-value">{new Date(data.lastPlayedAt).toLocaleString()}</span>
              </div>
            )}
            {data.resumeTime && data.resumeTime > 0 && (
              <div className="info-row">
                <span className="info-label">Resume Time:</span>
                <span className="info-value">{formatDuration(data.resumeTime)}</span>
              </div>
            )}
            {data.path && (
              <div className="info-row full-width">
                <span className="info-label">File Path:</span>
                <span className="info-value file-path">{data.path}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Performer Choice Modal */}
      {showPerformerChoice && clickedPerformer && (
        <div className="modal-overlay">
          <div className="modal-content performer-choice-modal" onClick={(e) => e.stopPropagation()}>
            <h3>View Performer: {clickedPerformer.name}</h3>
            <div className="performer-choice-buttons">
              <button
                className="choice-button primary"
                onClick={handleViewPerformerDetails}
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                </svg>
                Go to Performer Page
              </button>
              <button
                className="choice-button secondary"
                onClick={handleShowPerformerOverlay}
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z" />
                </svg>
                Tag Performer in Scene
              </button>
            </div>
            <button className="modal-close" onClick={closePerformerChoice}>Cancel</button>
          </div>
        </div>
      )}

      {/* Performer Overlay - Reusing existing StashPerformerOverlay component */}
      {selectedPerformer && (
        <StashPerformerOverlay
          performerId={selectedPerformer.id}
          sceneDate={data.date}
          sceneId={id}
          onClose={closePerformerOverlay}
        />
      )}

      {/* Scraper Search Modal */}
      {showScraperSearchModal && (
        <div className="modal-overlay">
          <div className="modal-content scraper-search-modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '700px', width: '90%' }}>
            <h3>🔎 Scraper Search Results</h3>
            {isSearchingScraper ? (
              <p style={{ textAlign: 'center', padding: '20px' }}>⏳ Searching...</p>
            ) : scraperSearchResults ? (
              scraperSearchResults.count === 0 ? (
                <p style={{ textAlign: 'center', padding: '20px', color: '#9ca3af' }}>No matches found.</p>
              ) : (
                <div style={{ maxHeight: '60vh', overflowY: 'auto' }}>
                  <p style={{ marginBottom: '12px', color: '#9ca3af', fontSize: '0.875rem' }}>
                    {scraperSearchResults.count} result{scraperSearchResults.count !== 1 ? 's' : ''} found
                  </p>
                  {scraperSearchResults.data.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        background: '#f3f4f6',
                        border: '1px solid #d1d5db',
                        borderRadius: '8px',
                        padding: '14px',
                        marginBottom: '12px',
                      }}
                    >
                      {item.imageLink && (
                        <img
                          src={item.imageLink}
                          alt={item.name || item.fileName}
                          style={{ width: '100%', maxHeight: '180px', objectFit: 'cover', borderRadius: '4px', marginBottom: '10px' }}
                          onError={(e) => { e.target.style.display = 'none'; }}
                        />
                      )}
                      <div style={{ display: 'grid', gap: '6px', fontSize: '0.875rem', color: '#111827' }}>
                        {item.name && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span style={{ color: '#6b7280' }}>Title: </span>
                            <strong>{item.name}</strong>
                            <button
                              onClick={() => handleApplyScraperTitle(item.name)}
                              style={{
                                marginLeft: 'auto',
                                padding: '2px 10px',
                                fontSize: '0.75rem',
                                background: '#3b82f6',
                                color: '#fff',
                                border: 'none',
                                borderRadius: '4px',
                                cursor: 'pointer',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              🔍 Parse as Filename
                            </button>
                          </div>
                        )}
                        {item.fileName && (
                          <div><span style={{ color: '#6b7280' }}>File: </span><span style={{ fontFamily: 'monospace' }}>{item.fileName}{item.fileExt ? `.${item.fileExt}` : ''}</span></div>
                        )}
                        {item.cast && (() => {
                          const cpr = castPerformerResults[item.id];
                          return (
                            <div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <span style={{ color: '#6b7280' }}>Cast: </span>
                                <span>{item.cast}</span>
                                <button
                                  onClick={() => handleMatchCast(item)}
                                  disabled={cpr?.loading}
                                  style={{
                                    marginLeft: 'auto',
                                    padding: '2px 10px',
                                    fontSize: '0.75rem',
                                    background: '#ec4899',
                                    color: '#fff',
                                    border: 'none',
                                    borderRadius: '4px',
                                    cursor: cpr?.loading ? 'not-allowed' : 'pointer',
                                    whiteSpace: 'nowrap',
                                    opacity: cpr?.loading ? 0.6 : 1,
                                  }}
                                >
                                  {cpr?.loading ? '⏳ Matching...' : '👤 Match Cast'}
                                </button>
                              </div>

                              {/* Matched / unmatched cast results */}
                              {cpr?.expanded && !cpr?.loading && (cpr?.matched?.length > 0 || cpr?.unmatched?.length > 0) && (
                                <div style={{ marginTop: '8px', padding: '10px', background: '#fff', border: '1px solid #e5e7eb', borderRadius: '6px' }}>
                                  {cpr.matched?.length > 0 && (() => {
                                    const deselected = cpr.deselected || new Set();
                                    const selectedCount = cpr.matched.filter(p => !deselected.has(p.id)).length;
                                    return (
                                      <div>
                                        <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#065f46', marginBottom: '4px' }}>
                                          ✓ Matched ({cpr.matched.length}) — click to deselect
                                        </div>
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '6px' }}>
                                          {cpr.matched.map(p => {
                                            const isDeselected = deselected.has(p.id);
                                            return (
                                              <span
                                                key={p.id}
                                                onClick={() => handleToggleCastPerformer(item.id, p.id)}
                                                title={isDeselected ? 'Click to re-select' : 'Click to exclude from apply'}
                                                style={{
                                                  padding: '2px 8px',
                                                  background: isDeselected ? '#f3f4f6' : (p.isNew ? '#dbeafe' : '#fce7f3'),
                                                  color: isDeselected ? '#9ca3af' : (p.isNew ? '#1d4ed8' : '#9d174d'),
                                                  borderRadius: '10px',
                                                  fontSize: '0.75rem',
                                                  cursor: 'pointer',
                                                  border: isDeselected ? '1px dashed #d1d5db' : '1px solid transparent',
                                                  textDecoration: isDeselected ? 'line-through' : 'none',
                                                  userSelect: 'none',
                                                  transition: 'all 0.15s',
                                                }}
                                              >
                                                {isDeselected ? '✗ ' : '✓ '}{p.name}
                                                {p.isNew && <span style={{ opacity: 0.7 }}> (new)</span>}
                                                {!p.isNew && p.matchedVia === 'alias' && <span style={{ opacity: 0.7 }}> (via {p.matchedAlias})</span>}
                                              </span>
                                            );
                                          })}
                                        </div>
                                        <button
                                          onClick={() => handleApplyCastPerformers(item)}
                                          disabled={cpr.applying || selectedCount === 0}
                                          style={{
                                            padding: '4px 14px',
                                            fontSize: '0.8rem',
                                            background: selectedCount === 0 ? '#9ca3af' : '#ec4899',
                                            color: '#fff',
                                            border: 'none',
                                            borderRadius: '4px',
                                            cursor: (cpr.applying || selectedCount === 0) ? 'not-allowed' : 'pointer',
                                            opacity: cpr.applying ? 0.6 : 1,
                                            marginTop: '2px',
                                          }}
                                        >
                                          {cpr.applying ? '⏳ Applying...' : `✓ Add ${selectedCount} Performer${selectedCount !== 1 ? 's' : ''} to Scene`}
                                        </button>
                                      </div>
                                    );
                                  })()}
                                  {cpr.unmatched?.length > 0 && (
                                    <div style={{ marginTop: cpr.matched?.length > 0 ? '10px' : 0 }}>
                                      <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#92400e', marginBottom: '4px' }}>✗ No match ({cpr.unmatched.length})</div>
                                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                                        {cpr.unmatched.map((p, i) => {
                                          const pname = typeof p === 'string' ? p : p.name;
                                          const isCreating = cpr.creating?.[pname];
                                          return (
                                            <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '2px 8px', background: '#fef3c7', color: '#92400e', borderRadius: '10px', fontSize: '0.75rem', border: '1px dashed #f59e0b' }}>
                                              {pname}
                                              <button
                                                onClick={() => handleCreatePerformerFromCast(item, pname)}
                                                disabled={isCreating}
                                                title={`Create performer "${pname}" in Stash`}
                                                style={{
                                                  padding: '0 4px',
                                                  fontSize: '0.7rem',
                                                  background: isCreating ? '#d1d5db' : '#6366f1',
                                                  color: '#fff',
                                                  border: 'none',
                                                  borderRadius: '4px',
                                                  cursor: isCreating ? 'not-allowed' : 'pointer',
                                                  lineHeight: 1.4,
                                                }}
                                              >
                                                {isCreating ? '⏳' : '+ Add'}
                                              </button>
                                            </span>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                        {item.keywords && (() => {
                          const ktr = keywordTagResults[item.id];
                          return (
                            <div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <span style={{ color: '#6b7280' }}>Keywords: </span>
                                <span>{item.keywords}</span>
                                <button
                                  onClick={() => handleMatchKeywords(item)}
                                  disabled={ktr?.loading}
                                  style={{
                                    marginLeft: 'auto',
                                    padding: '2px 10px',
                                    fontSize: '0.75rem',
                                    background: '#8b5cf6',
                                    color: '#fff',
                                    border: 'none',
                                    borderRadius: '4px',
                                    cursor: ktr?.loading ? 'not-allowed' : 'pointer',
                                    whiteSpace: 'nowrap',
                                    opacity: ktr?.loading ? 0.6 : 1,
                                  }}
                                >
                                  {ktr?.loading ? '⏳ Matching...' : '🏷️ Match Tags'}
                                </button>
                              </div>

                              {/* Matched / unmatched tag results */}
                              {ktr?.expanded && !ktr?.loading && (ktr?.matched?.length > 0 || ktr?.unmatched?.length > 0) && (
                                <div style={{ marginTop: '8px', padding: '10px', background: '#fff', border: '1px solid #e5e7eb', borderRadius: '6px' }}>
                                  {ktr.matched?.length > 0 && (() => {
                                    const deselected = ktr.deselected || new Set();
                                    // Deduplicate by ID (multiple keywords can match the same tag)
                                    const uniqueMatched = ktr.matched.filter((t, idx, arr) => arr.findIndex(x => x.id === t.id) === idx);
                                    const selectedCount = uniqueMatched.filter(t => !deselected.has(t.id)).length;
                                    return (
                                      <div>
                                        <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#065f46', marginBottom: '4px' }}>
                                          ✓ Matched ({uniqueMatched.length}) — click to deselect
                                        </div>
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '6px' }}>
                                          {uniqueMatched.map(t => {
                                            const isDeselected = deselected.has(t.id);
                                            return (
                                              <span
                                                key={t.id}
                                                onClick={() => handleToggleKeywordTag(item.id, t.id)}
                                                title={isDeselected ? 'Click to re-select' : 'Click to exclude from apply'}
                                                style={{
                                                  padding: '2px 8px',
                                                  background: isDeselected ? '#f3f4f6' : (t.isNew ? '#dbeafe' : '#d1fae5'),
                                                  color: isDeselected ? '#9ca3af' : (t.isNew ? '#1d4ed8' : '#065f46'),
                                                  borderRadius: '10px',
                                                  fontSize: '0.75rem',
                                                  cursor: 'pointer',
                                                  border: isDeselected ? '1px dashed #d1d5db' : '1px solid transparent',
                                                  textDecoration: isDeselected ? 'line-through' : 'none',
                                                  userSelect: 'none',
                                                  transition: 'all 0.15s',
                                                }}
                                              >
                                                {isDeselected ? '✗ ' : '✓ '}{t.name}
                                                {t.isNew && <span style={{ opacity: 0.7 }}> (new)</span>}
                                                {!t.isNew && t.matchedVia === 'alias' && <span style={{ opacity: 0.7 }}> (via {t.matchedAlias})</span>}
                                              </span>
                                            );
                                          })}
                                        </div>
                                        <button
                                          onClick={() => handleApplyKeywordTags(item)}
                                          disabled={ktr.applying || selectedCount === 0}
                                          style={{
                                            padding: '4px 14px',
                                            fontSize: '0.8rem',
                                            background: selectedCount === 0 ? '#9ca3af' : '#10b981',
                                            color: '#fff',
                                            border: 'none',
                                            borderRadius: '4px',
                                            cursor: (ktr.applying || selectedCount === 0) ? 'not-allowed' : 'pointer',
                                            opacity: ktr.applying ? 0.6 : 1,
                                            marginTop: '2px',
                                          }}
                                        >
                                          {ktr.applying ? '⏳ Applying...' : `✓ Apply ${selectedCount} Tag${selectedCount !== 1 ? 's' : ''} to Scene`}
                                        </button>
                                      </div>
                                    );
                                  })()}
                                  {ktr.unmatched?.length > 0 && (
                                    <div style={{ marginTop: ktr.matched?.length > 0 ? '10px' : 0 }}>
                                      <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#92400e', marginBottom: '4px' }}>✗ No match ({ktr.unmatched.length})</div>
                                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '6px' }}>
                                        {ktr.unmatched.map((t, i) => {
                                          const kname = typeof t === 'string' ? t : t.name;
                                          const isCreating = ktr.creating?.[kname];
                                          return (
                                            <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '2px 8px', background: '#fef3c7', color: '#92400e', borderRadius: '10px', fontSize: '0.75rem', border: '1px dashed #f59e0b' }}>
                                              {kname}
                                              <button
                                                onClick={() => handleCreateTagFromKeyword(item, kname)}
                                                disabled={isCreating}
                                                title={`Create tag "${kname}" in Stash`}
                                                style={{
                                                  padding: '0 4px',
                                                  fontSize: '0.7rem',
                                                  background: isCreating ? '#d1d5db' : '#6366f1',
                                                  color: '#fff',
                                                  border: 'none',
                                                  borderRadius: '4px',
                                                  cursor: isCreating ? 'not-allowed' : 'pointer',
                                                  lineHeight: 1.4,
                                                }}
                                              >
                                                {isCreating ? '⏳' : '+ Add'}
                                              </button>
                                            </span>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                        {item.threadUrl && (
                          <div>
                            <a
                              href={item.threadUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ color: '#60a5fa' }}
                            >
                              View Thread ↗
                            </a>
                          </div>
                        )}
                        <div style={{ color: '#9ca3af', fontSize: '0.75rem' }}>
                          Action: {item.action} &bull; {new Date(item.createdAt).toLocaleDateString()}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : null}
            <div style={{ textAlign: 'right', marginTop: '16px' }}>
              <button className="modal-close" onClick={() => setShowScraperSearchModal(false)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* Parse Filename Modal */}
      {showParseModal && parseData && (
        <div className="modal-overlay">
          <div className="modal-content parse-filename-modal" onClick={(e) => e.stopPropagation()}>
            <h3>📋 Review Parsed Filename</h3>
            
            {/* Parse Options Toggles */}
            <div className="parse-options">
              <label className="parse-option-toggle">
                <input
                  type="checkbox"
                  checked={parseStudio}
                  onChange={(e) => setParseStudio(e.target.checked)}
                />
                <span>Parse Studio</span>
              </label>
              <label className="parse-option-toggle">
                <input
                  type="checkbox"
                  checked={parseTitle}
                  onChange={(e) => setParseTitle(e.target.checked)}
                />
                <span>Parse Title</span>
              </label>
              <label className="parse-option-toggle">
                <input
                  type="checkbox"
                  checked={parsePerformers}
                  onChange={(e) => setParsePerformers(e.target.checked)}
                />
                <span>Parse Performers</span>
              </label>
            </div>
            
            <div className="parse-results">
              <div className="parse-tab-switcher">
                <button
                  type="button"
                  className={`parse-tab ${activeParseTab === 'fields' ? 'active' : ''}`}
                  onClick={() => setActiveParseTab('fields')}
                >
                  Review
                </button>
                <button
                  type="button"
                  className={`parse-tab ${activeParseTab === 'separators' ? 'active' : ''}`}
                  onClick={() => setActiveParseTab('separators')}
                >
                  Separators
                </button>
              </div>

              {activeParseTab === 'separators' ? (
                <>
                  <div className="parse-field">
                    <label>Treat these values as spaces:</label>
                    <textarea
                      value={parseSpaceSeparators}
                      onChange={(e) => setParseSpaceSeparators(e.target.value)}
                      className="parse-input parse-separator-textarea"
                      placeholder="Enter one separator per line or use commas"
                    />
                    <div className="parse-help-text">
                      Enter one separator per line (or comma-separated) for tokens the parser should replace with spaces before matching.
                    </div>
                  </div>

                  <div className="parse-field">
                    <label>Treat these values as performer separators:</label>
                    <textarea
                      value={parsePerformerSeparators}
                      onChange={(e) => setParsePerformerSeparators(e.target.value)}
                      className="parse-input parse-separator-textarea"
                      placeholder="Enter one separator per line or use commas"
                    />
                    <div className="parse-help-text">
                      Enter one separator per line (or comma-separated) of literal values or regex patterns prefixed with ## to treat as performer separators.
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {/* Filename Input with Refresh Button */}
                  <div className="parse-field">
                    <label>Filename to Parse:</label>
                    <div className="filename-input-wrapper">
                      <input
                        type="text"
                        value={editedFilename}
                        onChange={(e) => setEditedFilename(e.target.value)}
                        className="parse-input filename-input"
                        placeholder="Edit filename and refresh to re-parse"
                        disabled={isParsing}
                      />
                      <button
                        className="btn-refresh"
                        onClick={handleRefreshParse}
                        disabled={isParsing}
                        title="Re-parse with edited filename"
                      >
                        {isParsing ? '⏳' : '🔄'} Refresh
                      </button>
                    </div>
                  </div>

                  {/* Title Field */}
                  <div className="parse-field">
                    <label>Title:</label>
                    <input
                      type="text"
                      value={editedTitle}
                      onChange={(e) => setEditedTitle(e.target.value)}
                      className="parse-input"
                      placeholder="Scene title"
                    />
                  </div>

                  {/* Studio Field */}
                  <div className="parse-field">
                    <label>Studio:</label>
                    <div className="parse-field-with-status">
                      <input
                        type="text"
                        value={editedStudio}
                        onChange={(e) => setEditedStudio(e.target.value)}
                        className="parse-input"
                        placeholder="Studio name"
                      />
                      {parseData.matched.studio ? (
                        <span className="match-status matched">✓ Matched: {parseData.matched.studio.name}</span>
                      ) : parseData.unmatched.studio ? (
                        <span className="match-status unmatched">✗ Not found in database</span>
                      ) : null}
                    </div>
                  </div>

                  {/* Performers Field */}
                  <div className="parse-field">
                    <label>Performers:</label>
                    <div className="performers-list">
                      {editedPerformers.map((performer, index) => {
                        // Check if matched by name (could be primary match or alternative)
                        let matched = parseData.matched.performers.find(
                          p => p.name.toLowerCase().replace(/\s+/g, '') === performer.toLowerCase().replace(/\s+/g, '')
                        );
                        
                        // Check if it's an alternative of any matched performer
                        let selectedAlternative = null;
                        let primaryMatch = null;
                        if (!matched) {
                          for (const p of parseData.matched.performers) {
                            if (p.alternatives && p.alternatives.length > 0) {
                              const alt = p.alternatives.find(a => 
                                a.name.toLowerCase().replace(/\s+/g, '') === performer.toLowerCase().replace(/\s+/g, '')
                              );
                              if (alt) {
                                selectedAlternative = alt;
                                primaryMatch = p;
                                break;
                              }
                            }
                          }
                        }
                        
                        // Check if matched by alias
                        if (!matched && !selectedAlternative) {
                          matched = parseData.matched.performers.find(
                            p => p.matchedAlias && p.matchedAlias.toLowerCase().replace(/\s+/g, '') === performer.toLowerCase().replace(/\s+/g, '')
                          );
                        }
                        
                        const isUnmatched = parseData.unmatched.performers.some(p => {
                          const pName = typeof p === 'string' ? p : p.name;
                          return pName === performer;
                        });
                        
                        // Use primaryMatch for alternatives check (the original match that has alternatives)
                        const hasAlternatives = primaryMatch 
                          ? (primaryMatch.alternatives && primaryMatch.alternatives.length > 0)
                          : (matched && matched.alternatives && matched.alternatives.length > 0);
                        
                        // Get the actual match to display (either the selected alternative or the primary match)
                        const displayMatch = selectedAlternative || matched;
                        
                        return (
                          <div key={index} className="performer-item">
                            <div className="performer-input-wrapper">
                              <input
                                type="text"
                                value={performer}
                                onChange={(e) => {
                                  const newPerformers = [...editedPerformers];
                                  newPerformers[index] = e.target.value;
                                  setEditedPerformers(newPerformers);
                                  // Regenerate title with updated performers
                                  setEditedTitle(regenerateTitle(newPerformers, editedTitle));
                                }}
                                className="parse-input performer-input"
                              />
                              {hasAlternatives && (
                                <select
                                  className="performer-alternatives-dropdown"
                                  onChange={(e) => {
                                    if (e.target.value) {
                                      console.log(`🔄 Switching performer at index ${index} from "${performer}" to "${e.target.value}"`);
                                      const newPerformers = [...editedPerformers];
                                      newPerformers[index] = e.target.value;
                                      setEditedPerformers(newPerformers);
                                      console.log('   Updated editedPerformers:', newPerformers);
                                      // Regenerate title with updated performers
                                      const newTitle = regenerateTitle(newPerformers, editedTitle);
                                      console.log('   New title:', newTitle);
                                      setEditedTitle(newTitle);
                                    }
                                  }}
                                  value=""
                                >
                                  <option value="">Switch to alternative...</option>
                                  {(primaryMatch || matched).alternatives.map((alt, altIndex) => (
                                    <option key={altIndex} value={alt.name}>
                                      {alt.name}
                                      {alt.disambiguation ? ` (${alt.disambiguation})` : ''}
                                      {alt.matchedVia === 'alias' && alt.matchedAlias ? ` (via: ${alt.matchedAlias})` : ''}
                                    </option>
                                  ))}
                                </select>
                              )}
                            </div>
                            <div className="performer-status-actions">
                              {displayMatch && (
                                <span className="match-status matched">
                                  ✓ {displayMatch.name}
                                  {displayMatch.disambiguation && (
                                    <span style={{ color: '#6b7280', marginLeft: '0.25rem', fontSize: '0.875rem' }}>
                                      ({displayMatch.disambiguation})
                                    </span>
                                  )}
                                  {displayMatch.matchedVia === 'alias' && displayMatch.matchedAlias && (
                                    <span className="alias-info"> (via alias: {displayMatch.matchedAlias})</span>
                                  )}
                                  {selectedAlternative && (
                                    <span className="alternatives-info" style={{ color: '#10b981', marginLeft: '0.25rem' }}>
                                      (Alternative selected)
                                    </span>
                                  )}
                                  {hasAlternatives && !selectedAlternative && (
                                    <span className="alternatives-count"> (+{(primaryMatch || matched).alternatives.length} more)</span>
                                  )}
                                </span>
                              )}
                              {isUnmatched && (
                                <span className="match-status unmatched">✗ Not found</span>
                              )}
                              <button
                                className="btn-create-performer"
                                onClick={() => handleCreatePerformerFromParse(performer)}
                                disabled={creatingPerformers.has(performer)}
                                title="Create new performer in Stash with this name"
                              >
                                {creatingPerformers.has(performer) ? '⏳ Creating...' : '✨ Create New'}
                              </button>
                            </div>
                            <button
                              className="remove-performer-btn"
                              onClick={() => setEditedPerformers(editedPerformers.filter((_, i) => i !== index))}
                              title="Remove performer"
                            >
                              ✕
                            </button>
                          </div>
                        );
                      })}
                      <button
                        className="add-performer-btn"
                        onClick={() => setEditedPerformers([...editedPerformers, ''])}
                      >
                        + Add Performer
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="modal-actions">
              <button className="btn-accept" onClick={handleAcceptParse}>
                ✓ Accept & Update
              </button>
              <button className="btn-cancel" onClick={() => setShowParseModal(false)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Scrape URL Input Modal (Generic for all scrapers) */}
      {showScrapeModal && (
        <div className="modal-overlay">
          <div className="modal-content scrape-url-modal" onClick={(e) => e.stopPropagation()}>
            <h3>🌐 Scrape {selectedScraper ? selectedScraper.siteName : 'GEVI'} Metadata</h3>
            
            <div className="scrape-url-input">
              <label>{selectedScraper ? selectedScraper.siteName : 'GEVI'} Episode URL:</label>
              <input
                type="text"
                value={scrapeUrl}
                onChange={(e) => setScrapeUrl(e.target.value)}
                className="url-input"
                placeholder="https://gayeroticvideoindex.com/episode/12345"
                disabled={isScraping || isSearching}
              />
              
              {/* AEBN Scene Number Input - only show for AEBN scraper */}
              {selectedScraper?.siteName === 'AEBN' && (
                <div style={{ marginTop: '10px' }}>
                  <label>Scene Number (optional):</label>
                  <input
                    type="number"
                    value={aebnSceneNumber}
                    onChange={(e) => setAebnSceneNumber(e.target.value)}
                    className="url-input"
                    placeholder="e.g., 1, 2, 3..."
                    min="1"
                    disabled={isScraping || isSearching}
                    style={{ width: '150px' }}
                  />
                  <p className="help-text" style={{ fontSize: '12px', color: '#666', marginTop: '5px' }}>
                    If you know the scene number, enter it here to scrape that specific scene directly without performer matching
                  </p>
                </div>
              )}
              
              <p className="help-text">
                Enter the GEVI episode URL to extract metadata, or use Search to find the scene by performers
              </p>
            </div>

            {/* Search Results */}
            {searchResults && (
              <div className="search-results" style={{ 
                marginTop: '20px', 
                padding: '15px', 
                backgroundColor: '#f5f5f5', 
                borderRadius: '8px',
                maxHeight: '600px',
                overflowY: 'auto',
                border: '2px solid #3b82f6'
              }}>
                <div style={{ 
                  position: 'sticky', 
                  top: 0, 
                  backgroundColor: '#f5f5f5', 
                  paddingBottom: '10px',
                  marginBottom: '10px',
                  borderBottom: '2px solid #e5e7eb',
                  zIndex: 1
                }}>
                  {searchResults?.isProcessingSelection && (
                    <div style={{
                      marginBottom: '8px',
                      padding: '8px 10px',
                      borderRadius: '6px',
                      backgroundColor: '#dbeafe',
                      color: '#1d4ed8',
                      fontSize: '13px',
                      fontWeight: '600'
                    }}>
                      ⏳ Finishing the scrape and GEVI follow-up before showing review details...
                    </div>
                  )}
                  <h4 style={{ marginBottom: '5px', fontSize: '16px', color: '#1f2937', fontWeight: '600' }}>
                    Found {searchResults.scenes.length} {searchResults.isSceneSearch ? 
                      (searchResults.scenes.length === 1 ? 'scene' : 'scenes') : 
                      (searchResults.scenes.length === 1 ? 'movie' : 'movies')}
                    {searchResults.allPerformers ? ` (searched for: ${searchResults.allPerformers.join(', ')})` : 
                     searchResults.searchedPerformers ? 
                       ` (searched for: ${searchResults.searchedPerformers.join(', ')})` :
                     searchResults.searchedTitle ?
                       ` (searched for title: "${searchResults.searchedTitle}")` :
                     searchResults.firstPerformer ?
                       ` with ${searchResults.firstPerformer.name} and ${searchResults.secondPerformer}` :
                       ''}
                  </h4>
                  {searchResults.scenes.length > 3 && (
                    <p style={{ fontSize: '12px', color: '#6b7280', margin: '5px 0 0 0' }}>
                      💡 Scroll down to see all {searchResults.scenes.length} results
                    </p>
                  )}
                </div>
                {searchResults.scenes.map((scene, idx) => (
                  <div 
                    key={idx} 
                    style={{ 
                      display: 'flex',
                      gap: '12px',
                      padding: '10px', 
                      marginBottom: '8px', 
                      backgroundColor: 'white', 
                      borderRadius: '4px',
                      border: '1px solid #ddd',
                      transition: 'all 0.2s',
                      alignItems: 'center'
                    }}
                  >
                    {scene.image && (
                      <img 
                        src={scene.image} 
                        alt={scene.title}
                        style={{
                          width: '120px',
                          height: '68px',
                          objectFit: 'cover',
                          borderRadius: '4px',
                          flexShrink: 0
                        }}
                        onError={(e) => {
                          e.target.style.display = 'none';
                        }}
                      />
                    )}
                    <div 
                      style={{ 
                        flex: 1, 
                        cursor: 'pointer' 
                      }}
                      onClick={() => {
                        if (searchResults?.isProcessingSelection || isScraping) {
                          return;
                        }

                        // Handle stash-box results
                        if (searchResults.isStashBox) {
                          handleSelectStashBoxResult(scene);
                          return;
                        }
                        
                        // Only pass movieData if this is a movie search (not scene search)
                        if (searchResults.isSceneSearch || searchResults.isSceneSearchByTitle || searchResults.isSmartScrape) {
                          // Scene search - just populate URL for scraping
                          handleSelectSearchResult(scene.url);
                        } else if (scene.matchedPerformers) {
                          // Movie search - handle movie creation/linking
                          handleSelectSearchResult(scene.url, scene);
                        } else {
                          // Fallback - just populate URL
                          handleSelectSearchResult(scene.url);
                        }
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.color = '#8b5cf6';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.color = 'inherit';
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                        <span style={{ fontWeight: '500', color: '#333' }}>{scene.title}</span>
                        {/* Only show movie badges for movie search results */}
                        {!searchResults.isSceneSearch && !searchResults.isSceneSearchByTitle && !searchResults.isSmartScrape && scene.existingMovieId && (
                          <span style={{ 
                            fontSize: '11px', 
                            padding: '2px 6px', 
                            backgroundColor: '#10b981', 
                            color: 'white', 
                            borderRadius: '3px',
                            fontWeight: '600'
                          }}>
                            ✓ IN DATABASE
                          </span>
                        )}
                        {!searchResults.isSceneSearch && !searchResults.isSceneSearchByTitle && !searchResults.isSmartScrape && scene.matchedPerformers && !scene.existingMovieId && (
                          <span style={{ 
                            fontSize: '11px', 
                            padding: '2px 6px', 
                            backgroundColor: '#f59e0b', 
                            color: 'white', 
                            borderRadius: '3px',
                            fontWeight: '600'
                          }}>
                            ✦ NEW MOVIE
                          </span>
                        )}
                      </div>
                      {/* Show matched performers for both scene and movie searches */}
                      {scene.matchedPerformers && scene.matchedPerformers.length > 0 && (
                        <div style={{ fontSize: '12px', color: '#10b981', marginBottom: '2px', fontWeight: '600' }}>
                          ✓ {scene.matchedPerformers.length} {scene.matchedPerformers.length === 1 ? 'match' : 'matches'}: {scene.matchedPerformers.join(', ')}
                        </div>
                      )}
                      {/* Only show movie action hints for movie searches */}
                      {!searchResults.isSceneSearch && !searchResults.isSceneSearchByTitle && !searchResults.isSmartScrape && scene.existingMovieId && (
                        <div style={{ fontSize: '12px', color: '#059669', marginBottom: '4px', fontStyle: 'italic' }}>
                          → Will link scene to existing movie
                        </div>
                      )}
                      {!searchResults.isSceneSearch && !searchResults.isSceneSearchByTitle && !searchResults.isSmartScrape && scene.matchedPerformers && !scene.existingMovieId && (
                        <div style={{ fontSize: '12px', color: '#d97706', marginBottom: '4px', fontStyle: 'italic' }}>
                          → Will create new movie and link scene
                        </div>
                      )}
                      {/* Show scene info hint for scene searches */}
                      {(searchResults.isSceneSearch || searchResults.isSceneSearchByTitle || searchResults.isSmartScrape) && (
                        <div style={{ fontSize: '12px', color: '#6366f1', marginBottom: '4px', fontStyle: 'italic' }}>
                          → Click to populate URL and scrape scene metadata
                        </div>
                      )}
                      {scene.studio && (
                        <div style={{ fontSize: '12px', color: '#8b5cf6', marginBottom: '2px' }}>
                          🎬 {typeof scene.studio === 'string' ? scene.studio : scene.studio.name}
                        </div>
                      )}
                      {scene.performers && (
                        <div style={{ fontSize: '12px', color: '#666', marginBottom: '2px' }}>
                          👥 {typeof scene.performers === 'string' ? scene.performers : scene.performers.map(p => p.name).join(', ')}
                        </div>
                      )}
                      {(() => {
                        const breakdowns = Array.isArray(scene.scenes) ? scene.scenes : Array.isArray(scene.sceneBreakdown) ? scene.sceneBreakdown : [];
                        if (breakdowns.length === 0) {
                          return null;
                        }

                        return (
                          <div style={{ fontSize: '12px', color: '#4338ca', marginBottom: '4px' }}>
                            <div style={{ fontWeight: '600', marginBottom: '3px' }}>🎞️ Scene breakdown:</div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                              {breakdowns.map((movieScene, sceneIndex) => {
                                const performerNames = (movieScene.performers || []).map((performer) => performer?.name || performer).filter(Boolean);
                                const label = movieScene.sceneNumber ? `Scene ${movieScene.sceneNumber}` : `Scene ${sceneIndex + 1}`;
                                return (
                                  <div key={`${label}-${sceneIndex}`} style={{ fontSize: '11px', color: '#374151', lineHeight: 1.3 }}>
                                    <span style={{ fontWeight: '600' }}>{label}</span>
                                    {performerNames.length > 0 ? <> • {performerNames.join(', ')}</> : null}
                                    {movieScene.details ? <> • {movieScene.details.length > 80 ? `${movieScene.details.slice(0, 80)}...` : movieScene.details}</> : null}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}
                      {scene.date && (
                        <div style={{ fontSize: '11px', color: '#999', marginBottom: '4px' }}>
                          📅 {scene.date}
                        </div>
                      )}
                      <div style={{ fontSize: '12px', color: '#666', fontStyle: 'italic' }}>
                        Click to select this {searchResults.allPerformers ? 'movie' : 'scene'}
                      </div>
                    </div>
                    <a
                      href={scene.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      style={{
                        padding: '6px 12px',
                        backgroundColor: '#8b5cf6',
                        color: 'white',
                        borderRadius: '4px',
                        textDecoration: 'none',
                        fontSize: '12px',
                        fontWeight: '500',
                        transition: 'background-color 0.2s',
                        flexShrink: 0
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.backgroundColor = '#7c3aed';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.backgroundColor = '#8b5cf6';
                      }}
                    >
                      🔗 View on GEVI
                    </a>
                  </div>
                ))}
              </div>
            )}

            <div className="modal-actions">
              {/* YAML Scraper specific buttons */}
              {selectedScraper && (
                <>
                  {/* Search by Performers - only show if scraper supports NAME search */}
                  {(!selectedScraper.supportedScrapes || selectedScraper.supportedScrapes.includes('NAME')) && (
                    <button 
                      className="btn-primary" 
                      onClick={handleSearchYamlScraper}
                      disabled={
                        isScraping || 
                        isSearching || 
                        !data || 
                        !data.performers || 
                        data.performers.length < 1
                      }
                      style={{ marginRight: '10px' }}
                      title={`Search ${selectedScraper.name} by performers (requires 1+ performer)`}
                    >
                      {isSearching ? '⏳ Searching...' : `🔎 Search by Performers`}
                    </button>
                  )}
                  {/* Search by Title - only show if scraper supports NAME search */}
                  {(!selectedScraper.supportedScrapes || selectedScraper.supportedScrapes.includes('NAME')) && (
                    <button 
                      className="btn-primary" 
                      onClick={handleSearchYamlScraperByTitle}
                      disabled={
                        isScraping || 
                        isSearching || 
                        !data || 
                        !data.title
                      }
                      style={{ marginRight: '10px' }}
                      title={`Search ${selectedScraper.name} by title (requires title)`}
                    >
                      {isSearching ? '⏳ Searching...' : `📝 Search by Title`}
                    </button>
                  )}
                  {/* Smart Scrape button - only for Stash native scrapers that support FRAGMENT */}
                  {(selectedScraper.isStashNative || selectedScraper.type === 'StashNativeScraperService') && 
                   (!selectedScraper.supportedScrapes || selectedScraper.supportedScrapes.includes('FRAGMENT')) && (
                    <button 
                      className="btn-primary" 
                      onClick={handleSmartScrape}
                      disabled={
                        isScraping || 
                        isSearching || 
                        !data || 
                        (!data.title && !data.code && (!data.urls || data.urls.length === 0))
                      }
                      style={{ 
                        marginRight: '10px',
                        background: '#10b981',
                        borderLeft: '4px solid #34d399'
                      }}
                      title={`Smart scrape using all available metadata (title, code, date, URLs)`}
                    >
                      {isSearching ? '⏳ Searching...' : `🧠 Smart Scrape`}
                    </button>
                  )}
                </>
              )}
              
              {/* GEVI specific buttons */}
              {!selectedScraper && (
                <>
                  <button 
                    className="btn-primary" 
                    onClick={handleSearchGevi}
                    disabled={
                      isScraping || 
                      isSearching || 
                      !data || 
                      !data.performers || 
                      data.performers.length < 2
                    }
                    style={{ marginRight: '10px' }}
                    title="Search GEVI by performers (requires 2+ performers)"
                  >
                    {isSearching ? '⏳ Searching...' : '🔎 Search by Performers'}
                  </button>
                  <button 
                    className="btn-primary" 
                    onClick={handleSearchGeviByTitle}
                    disabled={
                      isScraping || 
                      isSearching || 
                      !data || 
                      !data.title || 
                      !data.studio || 
                      !data.studio.geviUrl
                    }
                    style={{ marginRight: '10px' }}
                    title={
                      !data?.studio?.geviUrl 
                        ? 'Studio must have a GEVI URL set (go to studio page to set it)' 
                        : !data?.title 
                        ? 'Scene must have a title' 
                        : 'Search for this scene on the studio\'s GEVI page by title'
                    }
                  >
                    {isSearching ? '⏳ Searching...' : `📝 Search by Title`}
                  </button>
                  <button 
                    className="btn-primary" 
                    onClick={handleSearchGeviMovies}
                    disabled={
                      isScraping || 
                      isSearching || 
                      !data || 
                      (
                        // Need either 2+ performers OR (studio with GEVI URL + title)
                        (!data.performers || data.performers.length < 2) &&
                        (!data.studio?.geviUrl || !data.title)
                      )
                    }
                    style={{ marginRight: '10px' }}
                    title={
                      !data 
                        ? 'Loading scene data...' 
                        : (data.performers && data.performers.length >= 2)
                        ? 'Search GEVI movies table using scene performers'
                        : (data.studio?.geviUrl && data.title)
                        ? 'Search GEVI movies table on studio page by title'
                        : 'Scene needs either:\n- At least 2 performers, OR\n- Studio with GEVI URL and scene title'
                    }
                  >
                    {isSearching ? '⏳ Searching...' : '🎬 Search Movies'}
                  </button>
                </>
              )}
              <button 
                className="btn-accept" 
                onClick={handleScrapeGevi}
                disabled={isScraping || isSearching || !scrapeUrl.trim()}
              >
                {isScraping ? '⏳ Scraping...' : '🔍 Scrape'}
              </button>
              <button 
                className="btn-cancel" 
                onClick={() => {
                  setShowScrapeModal(false);
                  setSearchResults(null);
                }}
                disabled={isScraping || isSearching}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stash-Box Search Options Modal */}
      {showStashBoxSearchModal && selectedStashBoxScraper && (
        <div className="modal-overlay">
          <div className="modal-content scrape-url-modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '600px' }}>
            <h3>📦 {selectedStashBoxScraper.name} Search Options</h3>
            
            <div style={{ marginBottom: '20px' }}>
              <p style={{ color: '#666', fontSize: '14px', marginBottom: '15px' }}>
                Choose how to search {selectedStashBoxScraper.name}:
              </p>
              
              {/* Search Type Selection */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '20px' }}>
                <label style={{ 
                  padding: '12px', 
                  border: stashBoxSearchType === 'fragment' ? '2px solid #06b6d4' : '1px solid #ddd',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  background: stashBoxSearchType === 'fragment' ? '#ecfeff' : 'white',
                  transition: 'all 0.2s'
                }}>
                  <input
                    type="radio"
                    value="fragment"
                    checked={stashBoxSearchType === 'fragment'}
                    onChange={(e) => {
                      setStashBoxSearchType(e.target.value);
                      setStashBoxSearchQuery('');
                    }}
                    style={{ marginRight: '10px' }}
                  />
                  <strong>Fragment Scrape (Recommended)</strong>
                  <div style={{ fontSize: '13px', color: '#666', marginLeft: '24px', marginTop: '4px' }}>
                    Uses existing scene data (title, performers, studio) to find matches
                  </div>
                </label>
                
                <label style={{ 
                  padding: '12px', 
                  border: stashBoxSearchType === 'title' ? '2px solid #06b6d4' : '1px solid #ddd',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  background: stashBoxSearchType === 'title' ? '#ecfeff' : 'white',
                  transition: 'all 0.2s'
                }}>
                  <input
                    type="radio"
                    value="title"
                    checked={stashBoxSearchType === 'title'}
                    onChange={(e) => {
                      setStashBoxSearchType(e.target.value);
                      // Don't set query here - let the input value handle it
                    }}
                    style={{ marginRight: '10px' }}
                  />
                  <strong>Search by Title</strong>
                  <div style={{ fontSize: '13px', color: '#666', marginLeft: '24px', marginTop: '4px' }}>
                    Search for scenes by title text
                  </div>
                </label>
                
                <label style={{ 
                  padding: '12px', 
                  border: stashBoxSearchType === 'performers' ? '2px solid #06b6d4' : '1px solid #ddd',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  background: stashBoxSearchType === 'performers' ? '#ecfeff' : 'white',
                  transition: 'all 0.2s'
                }}>
                  <input
                    type="radio"
                    value="performers"
                    checked={stashBoxSearchType === 'performers'}
                    onChange={(e) => {
                      setStashBoxSearchType(e.target.value);
                      // Don't set query here - let the input value handle it
                    }}
                    style={{ marginRight: '10px' }}
                  />
                  <strong>Search by Performers</strong>
                  <div style={{ fontSize: '13px', color: '#666', marginLeft: '24px', marginTop: '4px' }}>
                    Search for scenes by performer names
                  </div>
                </label>
              </div>
              
              {/* Query Input for title/performers search */}
              {stashBoxSearchType !== 'fragment' && (
                <div style={{ marginBottom: '20px' }}>
                  <label style={{ display: 'block', marginBottom: '8px', fontWeight: '500' }}>
                    {stashBoxSearchType === 'title' ? 'Scene Title:' : 'Performer Names (comma-separated):'}
                  </label>
                  <input
                    type="text"
                    value={stashBoxSearchType === 'title' 
                      ? (stashBoxSearchQuery || data?.title || '') 
                      : (stashBoxSearchQuery || data?.performers?.map(sp => {
                          const performer = sp.performer || sp;
                          return performer.name;
                        }).join(', ') || '')
                    }
                    onChange={(e) => setStashBoxSearchQuery(e.target.value)}
                    className="url-input"
                    placeholder={stashBoxSearchType === 'title' ? 'Enter scene title...' : 'John Doe, Jane Smith'}
                    disabled={isScraping}
                    style={{ width: '100%' }}
                  />
                </div>
              )}
            </div>

            <div className="modal-actions">
              <button 
                className="btn-accept" 
                onClick={async () => {
                  setIsScraping(true);
                  setShowStashBoxSearchModal(false);
                  setShowScrapeModal(true); // Keep scrape modal open to show results
                  
                  try {
                    const endpoint = `/api/stash/scenes/${id}/scrape-stashbox`;
                    let requestBody = {
                      endpoint: selectedStashBoxScraper.endpoint
                    };
                    
                    // Build request based on search type
                    if (stashBoxSearchType === 'fragment') {
                      requestBody.searchType = 'scene_id';
                    } else if (stashBoxSearchType === 'title') {
                      requestBody.searchType = 'title';
                      // Use stashBoxSearchQuery if set, otherwise use scene title
                      requestBody.query = (stashBoxSearchQuery || data?.title || '').trim();
                    } else if (stashBoxSearchType === 'performers') {
                      requestBody.searchType = 'performers';
                      // Use stashBoxSearchQuery if set, otherwise calculate from scene performers
                      const defaultQuery = data?.performers?.map(sp => {
                        const performer = sp.performer || sp;
                        return performer.name;
                      }).join(', ') || '';
                      requestBody.query = (stashBoxSearchQuery || defaultQuery).trim();
                    }
                    
                    console.log(`📦 Searching ${selectedStashBoxScraper.name} with type: ${stashBoxSearchType}`);
                    console.log(`📦 Query: ${requestBody.query || '(fragment scraping)'}`);
                    
                    const response = await fetch(`${config.apiBaseUrl}${endpoint}`, {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json'
                      },
                      body: JSON.stringify(requestBody)
                    });

                    const result = await response.json();

                    if (result.success) {
                      const { results, searchType, source } = result.data;
                      
                      console.log(`📦 Stash-box search returned ${results.length} results`);
                      
                      // Show search results for selection
                      setSearchResults({
                        scenes: results,
                        isSceneSearch: true,
                        isStashBox: true,
                        searchType: searchType,
                        source: source
                      });
                    } else {
                      alert(`Scraping failed: ${result.error || 'Unknown error'}`);
                    }
                  } catch (error) {
                    console.error('Error scraping with stash-box:', error);
                    alert('Failed to scrape scene data');
                  } finally {
                    setIsScraping(false);
                  }
                }}
                disabled={isScraping}
              >
                {isScraping ? '⏳ Searching...' : '🔍 Search'}
              </button>
              <button 
                className="btn-cancel" 
                onClick={() => setShowStashBoxSearchModal(false)}
                disabled={isScraping}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Scrape All progress modal */}
      {scrapeAllStatus && (
        <div className="modal-overlay" style={{ zIndex: 1100 }}>
          <div className="modal-content" style={{ maxWidth: '340px', textAlign: 'center', padding: '2rem' }}>
            <div style={{ fontSize: '2rem', marginBottom: '1rem' }}>🧠</div>
            <h3 style={{ margin: '0 0 0.75rem' }}>Scrape All</h3>
            <p style={{ color: '#6b7280', marginBottom: '1.25rem', fontSize: '0.95rem' }}>{scrapeAllStatus}</p>
            <div style={{ display: 'flex', justifyContent: 'center', gap: '6px' }}>
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  style={{
                    width: '10px', height: '10px', borderRadius: '50%',
                    background: '#6366f1',
                    animation: 'scrapeAllDot 1.2s infinite',
                    animationDelay: `${i * 0.2}s`,
                    opacity: 0.3
                  }}
                />
              ))}
            </div>
            <style>{`@keyframes scrapeAllDot { 0%,80%,100%{opacity:.3;transform:scale(.8)} 40%{opacity:1;transform:scale(1)} }`}</style>
          </div>
        </div>
      )}

      {/* Scrape Review Modal */}
      {showScrapeReviewModal && scrapeData && (
        <ScrapeAllReviewModal
          isOpen={showScrapeReviewModal}
          onClose={() => setShowScrapeReviewModal(false)}
          sceneData={data}
          scrapeData={scrapeData}
          selectedMultiSourceResults={selectedMultiSourceResults}
          onToggleSelection={handleToggleMultiSourceSelection}
          onReviewResult={handleSelectStashBoxResult}
          onShowSelectionView={() => setScrapeData(prev => ({ ...(prev || {}), reviewView: 'selection' }))}
          onShowListView={() => setScrapeData(prev => ({ ...(prev || {}), reviewView: 'list' }))}
          onShowSelectedDetails={handleShowSelectedMultiSourceResults}
          onAccept={handleAcceptScrape}
          onApply={handleApplyAndNext}
          performerSelections={reviewPerformerSelections}
          onPerformerSelectionChange={setReviewPerformerSelections}
          groupSelections={reviewGroupSelections}
          onGroupSelectionChange={handleGroupMatchSelectionChange}
          fieldSelections={fieldSelections}
          onFieldSelectionChange={(field, value) => setFieldSelections(prev => ({ ...prev, [field]: value }))}
          onCreateGroup={handleCreateGroup}
          onCreateTag={handleCreateTag}
        />
      )}

      {/* Set/Update GEVI URL Modal */}
      {showGeviUrlModal && (
        <div className="modal-overlay">
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h3>🔗 {data?.geviUrl ? 'Update' : 'Set'} GEVI URL</h3>
            
            <div className="scrape-input-section">
              <label htmlFor="gevi-url-input">GEVI Episode URL:</label>
              <input
                id="gevi-url-input"
                type="text"
                value={geviUrlInput}
                onChange={(e) => setGeviUrlInput(e.target.value)}
                placeholder="https://gayeroticvideoindex.com/episode/..."
                disabled={isSavingGeviUrl}
                className="scrape-url-input"
              />
              <p style={{ fontSize: '0.9rem', color: '#666', marginTop: '0.5rem' }}>
                Enter the GEVI episode URL for this scene. This will be saved and used for future scraping.
              </p>
            </div>

            <div className="modal-actions">
              <button 
                className="btn-accept" 
                onClick={handleSaveGeviUrl}
                disabled={isSavingGeviUrl || !geviUrlInput.trim()}
              >
                {isSavingGeviUrl ? '⏳ Saving...' : '💾 Save URL'}
              </button>
              <button 
                className="btn-cancel" 
                onClick={() => setShowGeviUrlModal(false)}
                disabled={isSavingGeviUrl}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* URL Editor Modal */}
      {showUrlEditorModal && (
        <div className="modal-overlay">
          <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '700px', maxHeight: '80vh', overflow: 'auto' }}>
            <h3>✏️ Edit Scene URLs</h3>
            
            <div style={{ marginBottom: '1.5rem' }}>
              <p style={{ fontSize: '0.9rem', color: '#666', marginBottom: '1rem' }}>
                Add or edit URLs for this scene. These URLs will be synced to Stash.
              </p>
              
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {editingUrls.length === 0 ? (
                  <p style={{ color: '#9ca3af', fontStyle: 'italic', textAlign: 'center', padding: '2rem' }}>
                    No URLs yet. Click "Add URL" to get started.
                  </p>
                ) : (
                  editingUrls.map((url, index) => (
                    <div key={index} style={{ 
                      display: 'flex', 
                      gap: '8px', 
                      alignItems: 'center',
                      padding: '8px',
                      background: '#f9fafb',
                      borderRadius: '6px'
                    }}>
                      <span style={{ 
                        color: '#6b7280', 
                        fontSize: '13px', 
                        fontWeight: '600',
                        minWidth: '30px'
                      }}>
                        {index + 1}.
                      </span>
                      <input
                        type="text"
                        value={url}
                        onChange={(e) => handleUpdateUrl(index, e.target.value)}
                        placeholder="https://example.com/scene/..."
                        disabled={isSavingUrls}
                        style={{
                          flex: 1,
                          padding: '8px 12px',
                          border: '1px solid #d1d5db',
                          borderRadius: '4px',
                          fontSize: '13px',
                          fontFamily: 'monospace'
                        }}
                      />
                      <button
                        onClick={() => handleRemoveUrl(index)}
                        disabled={isSavingUrls}
                        style={{
                          padding: '6px 12px',
                          background: '#ef4444',
                          color: 'white',
                          border: 'none',
                          borderRadius: '4px',
                          cursor: isSavingUrls ? 'not-allowed' : 'pointer',
                          fontSize: '13px',
                          opacity: isSavingUrls ? 0.5 : 1
                        }}
                        title="Remove URL"
                      >
                        🗑️
                      </button>
                    </div>
                  ))
                )}
              </div>
              
              <button
                onClick={handleAddUrl}
                disabled={isSavingUrls}
                style={{
                  marginTop: '12px',
                  width: '100%',
                  padding: '10px',
                  background: '#10b981',
                  color: 'white',
                  border: 'none',
                  borderRadius: '6px',
                  cursor: isSavingUrls ? 'not-allowed' : 'pointer',
                  fontSize: '14px',
                  fontWeight: '500',
                  opacity: isSavingUrls ? 0.5 : 1
                }}
              >
                ➕ Add URL
              </button>
            </div>

            <div className="modal-actions">
              <button 
                className="btn-accept" 
                onClick={handleSaveUrls}
                disabled={isSavingUrls}
              >
                {isSavingUrls ? '⏳ Saving...' : '💾 Save URLs'}
              </button>
              <button 
                className="btn-cancel" 
                onClick={() => setShowUrlEditorModal(false)}
                disabled={isSavingUrls}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Studio Editor Modal */}
      {showStudioEditorModal && (
        <div className="modal-overlay">
          <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '600px', maxHeight: '80vh', overflow: 'auto' }}>
            <h3>🏢 Edit Studio</h3>
            
            <div style={{ marginBottom: '1.5rem' }}>
              <p style={{ fontSize: '0.9rem', color: '#666', marginBottom: '1rem' }}>
                Select a studio for this scene or remove the current studio assignment.
              </p>
              
              {data?.studio && (
                <div style={{ 
                  padding: '12px', 
                  background: '#f3f4f6', 
                  borderRadius: '6px', 
                  marginBottom: '1rem'
                }}>
                  <strong>Current Studio:</strong> {data.studio.name}
                </div>
              )}
              
              <input
                type="text"
                value={studioSearchQuery}
                onChange={(e) => setStudioSearchQuery(e.target.value)}
                placeholder="Search studios..."
                disabled={isUpdatingStudio}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  border: '1px solid #d1d5db',
                  borderRadius: '6px',
                  fontSize: '14px',
                  marginBottom: '12px'
                }}
              />
              
              <div style={{ 
                maxHeight: '300px', 
                overflowY: 'auto', 
                border: '1px solid #d1d5db', 
                borderRadius: '6px'
              }}>
                {availableStudios
                  .filter(studio => 
                    !studioSearchQuery || 
                    studio.name.toLowerCase().includes(studioSearchQuery.toLowerCase())
                  )
                  .map(studio => (
                    <div
                      key={studio.id}
                      onClick={() => !isUpdatingStudio && setSelectedStudioId(studio.id)}
                      style={{
                        padding: '12px',
                        cursor: isUpdatingStudio ? 'not-allowed' : 'pointer',
                        background: selectedStudioId === studio.id ? '#dbeafe' : 'white',
                        borderBottom: '1px solid #e5e7eb',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        opacity: isUpdatingStudio ? 0.6 : 1
                      }}
                    >
                      <span>{studio.name}</span>
                      {selectedStudioId === studio.id && <span>✓</span>}
                    </div>
                  ))}
                {availableStudios.filter(studio => 
                  !studioSearchQuery || 
                  studio.name.toLowerCase().includes(studioSearchQuery.toLowerCase())
                ).length === 0 && (
                  <div style={{ padding: '2rem', textAlign: 'center', color: '#9ca3af' }}>
                    No studios found
                  </div>
                )}
              </div>
            </div>

            <div className="modal-actions">
              <button 
                className="btn-accept" 
                onClick={handleUpdateStudio}
                disabled={isUpdatingStudio || !selectedStudioId}
              >
                {isUpdatingStudio ? '⏳ Updating...' : '💾 Update Studio'}
              </button>
              {data?.studio && (
                <button 
                  className="btn-danger" 
                  onClick={handleRemoveStudio}
                  disabled={isUpdatingStudio}
                  style={{ marginLeft: '8px' }}
                >
                  {isUpdatingStudio ? '⏳ Removing...' : '🗑️ Remove Studio'}
                </button>
              )}
              <button 
                className="btn-cancel" 
                onClick={() => setShowStudioEditorModal(false)}
                disabled={isUpdatingStudio}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Group/Movie Search Modal */}
      {showGroupSearchModal && (
        <div className="modal-overlay">
          <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '800px', maxHeight: '80vh', overflow: 'auto' }}>
            <h3>🎬 Add Group/Movie</h3>
            
            <div style={{ marginBottom: '1.5rem' }}>
              <p style={{ fontSize: '0.9rem', color: '#666', marginBottom: '1rem' }}>
                Search for a group/movie to add this scene to.
              </p>
              
              <div style={{ display: 'flex', gap: '8px', marginBottom: '1rem' }}>
                <input
                  type="text"
                  value={groupSearchQuery}
                  onChange={(e) => setGroupSearchQuery(e.target.value)}
                  onKeyPress={(e) => e.key === 'Enter' && handleSearchGroups()}
                  placeholder="Search groups by name..."
                  disabled={isSearchingGroups || isAddingGroup}
                  style={{
                    flex: 1,
                    padding: '10px 12px',
                    border: '1px solid #d1d5db',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
                <Button
                  onClick={handleSearchGroups}
                  disabled={isSearchingGroups || isAddingGroup || !groupSearchQuery.trim()}
                  variant="primary"
                >
                  {isSearchingGroups ? '🔍 Searching...' : '🔍 Search'}
                </Button>
              </div>

              {isSearchingGroups && (
                <div style={{ padding: '2rem', textAlign: 'center', color: '#6b7280' }}>
                  🔍 Searching groups...
                </div>
              )}

              {!isSearchingGroups && groupSearchResults.length > 0 && (
                <div style={{ 
                  maxHeight: '400px', 
                  overflowY: 'auto', 
                  border: '1px solid #d1d5db', 
                  borderRadius: '6px'
                }}>
                  {groupSearchResults.map(group => (
                    <div
                      key={group.id}
                      style={{
                        padding: '12px',
                        borderBottom: '1px solid #e5e7eb',
                        display: 'flex',
                        gap: '12px',
                        alignItems: 'center',
                        background: 'white'
                      }}
                    >
                      {group.frontImage && (
                        <img 
                          src={group.frontImage} 
                          alt={group.name}
                          style={{
                            width: '80px',
                            height: '120px',
                            objectFit: 'cover',
                            borderRadius: '4px'
                          }}
                        />
                      )}
                      <div style={{ flex: 1 }}>
                        <div style={{ fontWeight: '600', marginBottom: '4px' }}>{group.name}</div>
                        <div style={{ fontSize: '0.85rem', color: '#6b7280' }}>
                          {group.studio?.name && <span>🏢 {group.studio.name}</span>}
                          {group.date && <span style={{ marginLeft: '8px' }}>📅 {group.date}</span>}
                          {group.scenes?.length > 0 && (
                            <span style={{ marginLeft: '8px' }}>
                              🎬 {group.scenes.length} scene{group.scenes.length !== 1 ? 's' : ''}
                            </span>
                          )}
                        </div>
                      </div>
                      <Button
                        onClick={() => handleAddGroupToScene(group.id, group.name)}
                        disabled={isAddingGroup}
                        variant="primary"
                        size="sm"
                      >
                        {isAddingGroup ? '⏳ Adding...' : '+ Add'}
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              {!isSearchingGroups && groupSearchResults.length === 0 && groupSearchQuery && (
                <div style={{ 
                  padding: '2rem', 
                  textAlign: 'center', 
                  color: '#9ca3af',
                  border: '1px solid #d1d5db',
                  borderRadius: '6px'
                }}>
                  No groups found matching "{groupSearchQuery}"
                </div>
              )}

              <div style={{ marginTop: '1rem', display: 'flex', alignItems: 'center', gap: '8px', color: '#6b7280', fontSize: '0.9rem' }}>
                <span>Not in the list?</span>
                <Button
                  onClick={() => { setShowGroupSearchModal(false); setShowCreateGroupModal(true); }}
                  variant="secondary"
                  size="sm"
                >
                  ➕ Create new group{groupSearchQuery.trim() ? ` "${groupSearchQuery.trim()}"` : ''}
                </Button>
              </div>
            </div>

            <div className="modal-actions">
              <button 
                className="btn-cancel" 
                onClick={() => {
                  setShowGroupSearchModal(false);
                  setGroupSearchQuery('');
                  setGroupSearchResults([]);
                }}
                disabled={isAddingGroup}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {showCreateGroupModal && (
        <EditGroupModal
          group={{
            name: groupSearchQuery.trim(),
            studio: data.studio?.id ? { id: data.studio.id, name: data.studio.name } : null
          }}
          title="➕ New Group for This Scene"
          saveLabel="➕ Create Group & Add Scene"
          onClose={() => setShowCreateGroupModal(false)}
          onSaved={async (group) => {
            setShowCreateGroupModal(false);
            await handleAddGroupToScene(group.id, group.name);
          }}
        />
      )}

      {/* Delete Scene Confirmation Modal */}
      {showDeleteModal && (
        <div className="modal-overlay">
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ color: '#ef4444' }}>🗑️ Delete Scene</h3>
            
            <div style={{ marginBottom: '1.5rem' }}>
              <p style={{ fontSize: '1rem', marginBottom: '1rem' }}>
                Are you sure you want to delete this scene?
              </p>
              <p style={{ fontSize: '0.95rem', color: '#f59e0b', marginBottom: '0.5rem' }}>
                ⚠️ This will:
              </p>
              <ul style={{ fontSize: '0.9rem', color: '#9ca3af', marginLeft: '1.5rem' }}>
                <li>Delete the scene from the local database</li>
                <li>Delete the scene from Stash</li>
                <li>Delete the video file from disk</li>
                <li>Delete all generated content (screenshots, etc.)</li>
                <li>This action cannot be undone</li>
              </ul>
            </div>

            <div className="modal-actions">
              <button 
                className="btn-danger" 
                onClick={handleDeleteScene}
                disabled={isDeleting}
                style={{
                  backgroundColor: '#ef4444',
                  color: 'white'
                }}
              >
                {isDeleting ? '⏳ Deleting...' : '🗑️ Delete Permanently'}
              </button>
              <button 
                className="btn-cancel" 
                onClick={() => setShowDeleteModal(false)}
                disabled={isDeleting}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Performer Swap Modal */}
      <PerformerSwapModal
        isOpen={showSwapModal}
        onClose={() => {
          setShowSwapModal(false);
          setPerformerToSwap(null);
        }}
        sceneId={id}
        performer={performerToSwap}
        onSwapComplete={handleSwapComplete}
      />

      {/* Add Performer Modal */}
      <AddPerformerModal
        isOpen={showAddPerformerModal}
        onClose={() => setShowAddPerformerModal(false)}
        sceneId={id}
        existingPerformers={data?.performers?.map(p => p.performer || p) || []}
        onAddComplete={(updatedScene) => {
          console.log('✅ Performer added, refreshing scene data');
          setData(updatedScene);
          setShowAddPerformerModal(false);
        }}
      />

      {/* Merge Performers Modal */}
      {showMergeModal && (
        <MergePerformersModal
          performers={data.performers
            .map(p => p.performer || p)
            .filter(p => selectedPerformers.has(p.id))}
          onClose={() => setShowMergeModal(false)}
          onSuccess={handleMergeSuccess}
        />
      )}
    </div>
  );
}

