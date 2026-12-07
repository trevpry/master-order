export function milestoneView(data, milestone) {
  const stories = [...data.stories].sort((a, b) => a.milestone - b.milestone);
  const current = milestone === data.meta.activeMilestone;
  return {
    stories,
    current,
    visibleStories: stories.filter(story => story.milestone <= milestone),
    characters: data.characters.map(character => ({
      ...character,
      snapshot: [...character.snapshots].filter(snapshot => snapshot.milestone <= milestone).sort((a, b) => b.milestone - a.milestone)[0]
    })).filter(character => character.snapshot),
    nextTitle: current ? data.meta.nextTitle : stories.find(story => story.milestone > milestone)?.shortTitle,
    timeline: (data.timelineNodes || []).filter(node => node.milestone <= milestone),
    relationships: (data.relationships || []).filter(item => item.milestone <= milestone),
    philosophies: (data.philosophies || []).filter(item => item.milestone <= milestone),
    guides: (data.bridgeGuides || []).filter(item => item.milestone <= milestone)
  };
}
