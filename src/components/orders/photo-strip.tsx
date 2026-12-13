"use client";

import { useState } from "react";

import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";

export type PhotoTile = {
  id: string;
  signedUrl: string;
  originalName: string | null;
};

type Props = {
  photos: PhotoTile[];
};

export function PhotoStrip({ photos }: Props) {
  const [lightbox, setLightbox] = useState<PhotoTile | null>(null);

  return (
    <div className="border-t border-slate-100 px-4 py-3 bg-white">
      <div className="text-xs font-medium text-slate-600 mb-2">
        Reference photos {photos.length > 0 && `(${photos.length})`}
      </div>
      {photos.length === 0 ? (
        <p className="text-xs text-slate-400">No photos uploaded.</p>
      ) : (
        <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
          {photos.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setLightbox(p)}
              title="Click to enlarge"
              aria-label={`View ${p.originalName ?? "Room photo"}`}
              className="aspect-square rounded border border-slate-200 overflow-hidden bg-slate-100 block cursor-zoom-in transition hover:ring-2 hover:ring-teal-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={p.signedUrl}
                alt={p.originalName ?? "Room photo"}
                className="w-full h-full object-cover"
              />
            </button>
          ))}
        </div>
      )}
      <PhotoLightbox photo={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}

/**
 * Full-size view of one photo. Shared by the read-only strip and the order
 * page's editable room photos so both enlarge a photo the same way.
 */
export function PhotoLightbox({
  photo,
  onClose,
}: {
  photo: PhotoTile | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={!!photo}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="w-full max-w-[95vw] sm:max-w-2xl p-0 overflow-hidden">
        <DialogTitle className="px-4 py-3 text-sm font-medium text-slate-900 border-b border-slate-200">
          {photo?.originalName ?? "Room photo"}
        </DialogTitle>
        {photo && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={photo.signedUrl}
            alt={photo.originalName ?? "Room photo"}
            className="block w-full h-auto max-h-[80vh] object-contain bg-slate-100"
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
