import React from 'react';
import SceneCard from './SceneCard';

export default function SceneGrid({ scenes, onSceneClick, showSceneNumbers = false, onUnlinkClick = null, onSplitClick = null, onSceneNumberChange = null, selectedScenes = [], onToggleSelect = null, searchParams = null }) {
  if (!scenes || scenes.length === 0) {
    return (
      <div className="empty-state">
        <p>No scenes found</p>
      </div>
    );
  }

  return (
    <div className="content-grid scenes-grid">
      {scenes.map((scene, index) => (
        <SceneCard 
          key={scene.id} 
          scene={scene} 
          onSceneClick={onSceneClick}
          onUnlinkClick={onUnlinkClick}
          onSplitClick={onSplitClick}
          onSceneNumberChange={onSceneNumberChange}
          sceneNumber={showSceneNumbers ? (scene.sceneIndex ?? index + 1) : null}
          isSelected={selectedScenes.includes(scene.id)}
          onToggleSelect={onToggleSelect}
          searchParams={searchParams}
        />
      ))}
    </div>
  );
}
