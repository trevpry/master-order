import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSelectedPerformersForApply } from './scrapeReviewSelectionUtils.js';

test('buildSelectedPerformersForApply uses the selected review entry to map action codes to the chosen performer', () => {
  const reviewEntries = [
    {
      key: 'jane',
      name: 'Jane',
      defaultSelection: 'Jane',
      actionCode: 'OGRAT',
      options: ['Jane', 'Other Jane']
    }
  ];

  const matchedPerformers = [
    {
      id: 'perf-1',
      name: 'Jane',
      originalName: 'Jane',
      actionCode: 'OGRAT'
    }
  ];

  const scrapedPerformers = [
    {
      name: 'Jane',
      actionCode: 'OGRAT'
    }
  ];

  const result = buildSelectedPerformersForApply({
    reviewEntries,
    matchedPerformers,
    scrapedPerformers,
    performerSelections: { jane: 'Jane' }
  });

  assert.deepEqual(result, [
    {
      id: 'perf-1',
      name: 'Jane',
      originalName: 'Jane',
      actionCode: 'OGRAT',
      selectionValue: 'Jane'
    }
  ]);
});

test('buildSelectedPerformersForApply falls back to scraped performer action codes when no matched performer id is available', () => {
  const reviewEntries = [
    {
      key: 'jane',
      name: 'Jane',
      defaultSelection: 'Jane',
      actionCode: 'ATB',
      options: ['Jane']
    }
  ];

  const matchedPerformers = [];
  const scrapedPerformers = [
    {
      name: 'Jane',
      actionCode: 'ATB'
    }
  ];

  const result = buildSelectedPerformersForApply({
    reviewEntries,
    matchedPerformers,
    scrapedPerformers,
    performerSelections: { jane: 'Jane' }
  });

  assert.deepEqual(result, [
    {
      id: null,
      name: 'Jane',
      originalName: 'Jane',
      actionCode: 'ATB',
      selectionValue: 'Jane'
    }
  ]);
});

test('adding a same-name match as new clears its ID and uses the scraped action code', () => {
  const result = buildSelectedPerformersForApply({
    matchedPerformers: [{ id: 'existing', name: 'Jane', originalName: 'Jane', actionCode: 'OLD' }],
    scrapedPerformers: [{ name: 'Jane', actionCode: 'ATB' }],
    performerSelections: { jane: '__ADD_NEW__' }
  });

  assert.deepEqual(result, [{
    id: null,
    name: 'Jane',
    originalName: 'Jane',
    actionCode: 'ATB',
    selectionValue: '__ADD_NEW__'
  }]);
});

test('a compound add-new choice overrides an alias match without removing other performers', () => {
  const result = buildSelectedPerformersForApply({
    matchedPerformers: [
      { id: 'alias-match', name: 'Jane Local', originalName: 'Jane', actionCode: 'OLD' },
      { id: 'other', name: 'Bob', originalName: 'Bob' }
    ],
    scrapedPerformers: [{ name: 'Jane', actionCode: 'ATB' }, { name: 'Bob', actionCode: 'OGR' }],
    performerSelections: {
      jane: 'Jane Local',
      'gevi-movie-search:jane': '__ADD_NEW__'
    }
  });

  assert.deepEqual(result, [
    { id: null, name: 'Jane', originalName: 'Jane', actionCode: 'ATB', selectionValue: '__ADD_NEW__' },
    { id: 'other', name: 'Bob', originalName: 'Bob', actionCode: 'OGR', selectionValue: 'Bob' }
  ]);
  assert.deepEqual(result.filter(entry => entry.id).map(entry => entry.id), ['other']);
});
