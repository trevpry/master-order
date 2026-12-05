import React, { useEffect, useState } from 'react';
import Button from '../../../../../shared/components/Button';

function ItemPositionControls({ itemId, position, total, disabled, onMove }) {
  const [targetPosition, setTargetPosition] = useState(String(position));

  useEffect(() => {
    setTargetPosition(String(position));
  }, [position]);

  return (
    <form
      className="item-position-controls"
      onSubmit={event => {
        event.preventDefault();
        return onMove(Number(targetPosition));
      }}
    >
      <label htmlFor={`item-position-${itemId}`}>Position</label>
      <input
        id={`item-position-${itemId}`}
        type="number"
        min="1"
        max={total}
        step="1"
        required
        value={targetPosition}
        onChange={event => setTargetPosition(event.target.value)}
        disabled={disabled}
      />
      <span>of {total}</span>
      <Button type="submit" className="secondary" size="small" disabled={disabled}>Move</Button>
      <Button type="button" className="secondary" size="small" disabled={disabled || position === 1}
        onClick={() => onMove(1)}>
        Move to Top
      </Button>
      <Button type="button" className="secondary" size="small" disabled={disabled || position === total}
        onClick={() => onMove(total)}>
        Move to Bottom
      </Button>
    </form>
  );
}

export default ItemPositionControls;
