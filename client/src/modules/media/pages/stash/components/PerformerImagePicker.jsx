import { useId } from 'react';

export default function PerformerImagePicker({
  images, mainImage, onMainImageChange, additionalImages, onAdditionalImagesChange
}) {
  const groupName = useId();
  const selectMain = (url) => {
    const extras = new Set(additionalImages);
    if (mainImage && mainImage !== url) extras.add(mainImage);
    extras.delete(url);
    onAdditionalImagesChange([...extras]);
    onMainImageChange(url);
  };
  const toggleImage = (url) => {
    const extras = new Set(additionalImages);
    extras.has(url) ? extras.delete(url) : extras.add(url);
    onAdditionalImagesChange([...extras]);
  };

  return (
    <fieldset style={{ border: 0, padding: 0, margin: '1rem 0' }}>
      <legend>Performer images</legend>
      <p>Select images to add to Stash and tag with this performer. Choose one as the main portrait.</p>
      <label>
        <input type="radio" name={groupName} checked={!mainImage} onChange={() => selectMain(null)} />
        Keep existing main image
      </label>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: '12px', marginTop: '12px' }}>
        {images.map(({ url, displayUrl, sourceName }, index) => (
          <div key={url} style={{ border: mainImage === url ? '3px solid #10b981' : '1px solid #d1d5db', borderRadius: '8px', padding: '8px' }}>
            <img src={displayUrl || url} alt={`Scraped image ${index + 1}`} loading="lazy"
              style={{ width: '100%', height: '200px', objectFit: 'contain' }} />
            {sourceName && <div>{sourceName}</div>}
            <label style={{ display: 'block' }}>
              <input type="checkbox" checked={mainImage === url || additionalImages.includes(url)}
                disabled={mainImage === url} onChange={() => toggleImage(url)} />
              Add to gallery
            </label>
            <label style={{ display: 'block' }}>
              <input type="radio" name={groupName} checked={mainImage === url} onChange={() => selectMain(url)} />
              Main image
            </label>
          </div>
        ))}
      </div>
      {images.length === 0 && <p>No images found in the selected results.</p>}
    </fieldset>
  );
}
