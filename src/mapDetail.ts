/*
 * Détail des cartes hors ligne : décodage de `mapDetailData.ts` (généré par
 * `design/build-mapdata.py`), à la première carte dessinée seulement.
 */
import {
  BORDERS,
  DETAIL_Q,
  LAKES,
  PLACES,
  RIVERS,
  ROADS_MAJOR,
  ROADS_MINOR,
} from './mapDetailData';

export interface GeoLine {
  /** lon0, lat0, lon1, lat1, … */
  pts: Float32Array;
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

export interface Town {
  lon: number;
  lat: number;
  /** log2 de la population (+3 pour une capitale). */
  rank: number;
  name: string;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function decode(data: string): GeoLine[] {
  const value = new Int8Array(128).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) value[ALPHABET.charCodeAt(i)] = i;
  let pos = 0;
  const next = (): number => {
    let z = 0;
    let shift = 0;
    for (;;) {
      const c = value[data.charCodeAt(pos++)];
      z += (c & 31) * 2 ** shift;
      if (!(c & 32)) break;
      shift += 5;
    }
    return z % 2 ? -(z + 1) / 2 : z / 2;
  };
  const lines: GeoLine[] = [];
  while (pos < data.length) {
    const n = next();
    const line: GeoLine = {
      pts: new Float32Array(n * 2),
      minLon: 180,
      maxLon: -180,
      minLat: 90,
      maxLat: -90,
    };
    let x = 0;
    let y = 0;
    for (let i = 0; i < n; i++) {
      x += next();
      y += next();
      const lon = x / DETAIL_Q - 180;
      const lat = y / DETAIL_Q - 90;
      line.pts[2 * i] = lon;
      line.pts[2 * i + 1] = lat;
      line.minLon = Math.min(line.minLon, lon);
      line.maxLon = Math.max(line.maxLon, lon);
      line.minLat = Math.min(line.minLat, lat);
      line.maxLat = Math.max(line.maxLat, lat);
    }
    lines.push(line);
  }
  return lines;
}

const SOURCES = {
  roadsMajor: ROADS_MAJOR,
  roadsMinor: ROADS_MINOR,
  borders: BORDERS,
  lakes: LAKES,
  rivers: RIVERS,
};

const cache: Partial<Record<keyof typeof SOURCES, GeoLine[]>> = {};

export function geoLines(layer: keyof typeof SOURCES): GeoLine[] {
  return (cache[layer] ??= decode(SOURCES[layer]));
}

let towns: Town[] | null = null;

/** Villes de plus de 5 000 habitants, les plus grandes d'abord. */
export function allTowns(): Town[] {
  if (!towns) {
    towns = PLACES.split('\n')
      .map((row) => {
        const [x, y, rank, name] = row.split('|');
        return { lon: Number(x) / 100 - 180, lat: Number(y) / 100 - 90, rank: Number(rank), name };
      })
      .sort((a, b) => b.rank - a.rank);
  }
  return towns;
}
