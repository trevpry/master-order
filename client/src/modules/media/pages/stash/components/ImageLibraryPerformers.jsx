import { useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import config from '../../../../../config';

export default function ImageLibraryPerformers({ performers }) {
  const [hovered, setHovered] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef(null);
  const listId = useId();
  const visible = hovered || expanded;
  const label = `${performers.length} ${performers.length === 1 ? 'performer' : 'performers'}`;
  if (!performers.length) return <span>{label}</span>;

  return (
    <div className="stash-image-library-performers"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false);
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && visible) {
          setHovered(false);
          setExpanded(false);
          trigger.current?.focus();
        }
      }}>
      <button type="button" ref={trigger} className="stash-image-library-performers-trigger"
        aria-expanded={visible} aria-controls={listId} onClick={() => setExpanded(value => !value)}>
        {label}
      </button>
      {visible && (
        <div id={listId} className="stash-image-library-performers-list" aria-label="Linked performers">
          {performers.map(performer => {
            const name = performer.disambiguation ? `${performer.name} (${performer.disambiguation})` : performer.name;
            return (
              <Link key={performer.id} to={`/media/stash/performer/${encodeURIComponent(performer.id)}`}
                className="stash-image-library-performer">
                <span className="stash-image-library-performer-image">
                  <span aria-hidden="true">?</span>
                  {performer.hasImage && <img src={`${config.apiBaseUrl}/api/stash/image-proxy/performer/${encodeURIComponent(performer.id)}/image`}
                    alt="" loading="lazy" onError={event => { event.currentTarget.style.display = 'none'; }} />}
                </span>
                <span>{name}</span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
