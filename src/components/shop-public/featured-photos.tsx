'use client';

import { useState } from 'react';
import { ProductGallery } from './product-gallery';

/** All photos of a product on another page than its own, to swipe through. They can be tried in the builder's preview. */
export function FeaturedPhotos({ images, name, portrait }: { images: string[]; name: string; portrait: boolean }) {
  const [index, setIndex] = useState(0);
  return <div data-preview-control><ProductGallery images={images} name={name} index={index} onIndex={setIndex} show="dots" portrait={portrait} sizes="(min-width: 768px) 50vw, 100vw" /></div>;
}
