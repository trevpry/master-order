import { useState } from 'react';
import { milestoneView } from './milestoneView';

function Paragraph({ label, children }) {
  return <div><h4>{label}</h4><p>{children}</p></div>;
}

export default function CompanionViewer({ data }) {
  const [milestone, setMilestone] = useState(data.meta.activeMilestone);
  const [storyId, setStoryId] = useState('');
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const { stories, visibleStories, characters, current, nextTitle, timeline, relationships, philosophies, guides } = milestoneView(data, milestone);
  const story = visibleStories.find(item => item.id === storyId) || visibleStories.at(-1);
  const worlds = [...new Set(characters.map(character => character.world))];
  return <div className="lore-viewer">
    <header className="lore-hero">
      <span className="lore-eyebrow">{data.meta.brandTitle} / {data.meta.brandSubtitle}</span>
      <h2>{data.meta.universeName}</h2>
      <p>{nextTitle ? `Up next: ${nextTitle}` : 'Add your first completed work using the AI studio below.'}</p>
      <div className="lore-toolbar">
        <label>Knowledge boundary
          <select value={milestone} onChange={event => { setMilestone(Number(event.target.value)); setStoryId(''); }}>
            {!stories.length && <option value={0}>No completed milestones</option>}
            {stories.map(item => <option key={item.id} value={item.milestone}>#{item.milestone}: {item.shortTitle}</option>)}
          </select>
        </label>
        <span className="lore-shield">Historical spoiler shield: milestone #{milestone}</span>
      </div>
      <div className="lore-stats">
        <div><strong>{visibleStories.length}</strong><span>Completed works</span></div>
        <div><strong>{characters.length}</strong><span>Known figures</span></div>
        <div><strong>{current ? data.meta.settingTitle || story?.setting || 'Not set' : story?.setting || 'Not set'}</strong><span>Setting</span></div>
        {current && data.meta.threatTitle && <div><strong>{data.meta.threatTitle}</strong><span>{data.meta.threatSub}</span></div>}
      </div>
    </header>
    <nav className="lore-toolbar" aria-label="Companion sections">
      <a href="#lore-completed">Completed lore</a><a href="#lore-characters">Character codex</a>
      <a href="#lore-timeline">Timeline & connections</a><a href="#lore-philosophy">Philosophy</a><a href="#lore-bridge">Bridge guide</a>
    </nav>
    <section id="lore-completed" className="lore-panel">
      <h3>Completed lore</h3>
      <div className="lore-story-tabs">
        {visibleStories.map(item => <button type="button" key={item.id} aria-pressed={item.id === story?.id} onClick={() => setStoryId(item.id)}>#{item.milestone} {item.shortTitle}</button>)}
      </div>
      {story ? <article className={`lore-story lore-accent-${['emerald', 'amber', 'arcane', 'frost'].includes(story.accentColor) ? story.accentColor : 'amber'}`}>
        <span className="lore-eyebrow">{story.badgeText} / {story.format}</span>
        <h3>{story.fullTitle}</h3><p className="lore-muted">{story.era}</p>
        <p>{story.summary}</p>
        <div className="lore-grid"><Paragraph label="Key figures">{story.characters.join(' / ')}</Paragraph><Paragraph label="Setting">{story.setting}</Paragraph></div>
        {current && story.bookConnection && <Paragraph label="Established connections (recorded with this work)">{story.bookConnection}</Paragraph>}
      </article> : <p className="lore-muted">No completed lore yet. Export a prompt to create milestone #1.</p>}
    </section>
    <section id="lore-characters" className="lore-panel">
      <h3>Character codex</h3>
      <div className="lore-toolbar">
        <label>Filter<select value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="all">All figures</option><option value="major">Major figures</option>
          {worlds.map(world => <option value={`world:${world}`} key={world}>{world}</option>)}
        </select></label>
        <label>Search known figures<input value={search} onChange={event => setSearch(event.target.value)} placeholder="Character name" /></label>
      </div>
      <div className="lore-grid">
        {characters.filter(character => (filter === 'all' || (filter === 'major' ? character.tier === 'Major' : `world:${character.world}` === filter)) && character.name.toLowerCase().includes(search.toLowerCase())).map(character => <article className="lore-card" key={character.id}>
          <span className="lore-eyebrow">{character.tier} / {character.world} / #{character.snapshot.milestone}</span>
          <h3>{character.name}</h3><p className="lore-muted">{character.title}</p>
          <Paragraph label="History so far">{character.snapshot.history}</Paragraph>
          <Paragraph label="Current state">{character.snapshot.currentState}</Paragraph>
          <Paragraph label="Current location">{character.snapshot.currentLocation}</Paragraph>
          <p className="lore-muted">Source: {character.source}</p>
        </article>)}
      </div>
      {!characters.length && <p className="lore-muted">No characters known at this milestone.</p>}
    </section>
    <section id="lore-timeline" className="lore-panel">
      <h3>Timeline & connections</h3>
      <ol className="lore-timeline">
        {timeline.map(node => <li key={node.id}><span className="lore-eyebrow">Milestone #{node.milestone}</span><h4>{node.title}</h4><p>{node.summary}</p>
          {(node.connections || []).filter(id => timeline.some(item => item.id === id)).length > 0 && <p className="lore-muted">Connects to: {(node.connections || []).map(id => timeline.find(item => item.id === id)?.title).filter(Boolean).join(' / ')}</p>}
        </li>)}
      </ol>
      {relationships.map(item => <article className="lore-card" key={item.id}><h4>{item.from} &rarr; {item.to}</h4><p>{item.description}</p></article>)}
      {!timeline.length && !relationships.length && <p className="lore-muted">Export an AI update to add milestone-scoped timeline and relationship entries.</p>}
    </section>
    <section id="lore-philosophy" className="lore-panel">
      <h3>Philosophy radar</h3>
      <div className="lore-grid">{philosophies.map(item => <article className="lore-card" key={item.id}><h4>{item.title}</h4><p>{item.summary}</p></article>)}</div>
      {!philosophies.length && <p className="lore-muted">No structured philosophy entries yet. The supplied template only included story and character data; an AI update can add supported contrasts.</p>}
    </section>
    <section id="lore-bridge" className="lore-panel">
      <h3>Bridge guide</h3>
      <div className="lore-grid">{guides.map(item => <article className="lore-card" key={item.id}><h4>{item.title}</h4><p>{item.summary}</p></article>)}</div>
      {!guides.length && <p className="lore-muted">{current ? 'Established links to the next work appear in completed lore above.' : 'Next-work commentary is hidden when viewing an earlier milestone.'}</p>}
    </section>
  </div>;
}
