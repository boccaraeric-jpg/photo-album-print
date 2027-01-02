import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import type {
  ExportOptions,
  PageFormat,
  Photo,
  PhotoSize,
  ProPhotoSize,
} from './types';
import { readPrintBase64, readPrintImage } from './photoFiles';
import { fileDateStamp, formatPhotoDate, photoDate, reportDateFormat, summaryDate } from './dateFormat';
import { dict, localeTag, SUPPORTED, type Lang } from './i18n';
import {
  pageBackground,
  paginateEntries,
  PER_PAGE,
  paginateProEntries,
  wideSlots,
  PRO_LAYOUT,
  proFrameH,
  PRO_SMALL_DT,
  type AlbumPage,
  PRO_SUMMARY,
  proLargeFrameH,
} from './paginate';
import { MONTSERRAT_500, MONTSERRAT_800 } from './montserratFonts';
import { CAVEAT_400, CAVEAT_700, LORA_400, LORA_700 } from './albumFonts';
import { richToHtml, stripMarks } from './richText';
import { fixElisions } from './typography';
import { formatCoords, metaLine, properPlace } from './placeName';
import {
  buildMapModel,
  buildMiniMapModel,
  FULL_MAP,
  MAP_GAP,
  MAP_SHARE,
  MAP_SHARE_BELOW,
  splitBelow,
  belowMapArt,
  splitBeside,
  mapPhotoIds,
  MINI_H,
  MINI_W,
  miniPinItems,
  photoCoords,
  photosOfMappedPlaces,
  type MapItem,
  type MapModel,
  type MapRect,
} from './albumMap';
import { mapImagesFor } from './mapSnapshot';
import {
  CAPTION_INK,
  COMMENT_BASE,
  ALBUM_CREDIT,
  LOGO_MARK_SCALE,
  LOGO_MARK_SVG,
  COMMENT_SCALE,
  coverTitleLayout,
  COVER_W,
  estimateLines,
  FULL_PAGE,
  PRO_TEXT_SCALE,
  commentShrink,
  coverPicks,
  effectiveCover,
  famsUsed,
  gridLayout,
  GRID,
  META_INK,
  META_INK_DARK,
  META_SIZE,
  END_CREDIT_SIZE,
  POLAROID,
  polaroidBox,
  scatterSlots,
  SCATTER_TITLE,
  seedOf,
  TYPE_SPECS,
  LISERET,
  mutedInk,
  PHOTO_RADIUS,
  type FontFam,
} from './albumStyle';
import {
  effectiveFormat,
  heightCut,
  isSquare,
  PAGE_FORMATS,
  pageHeight,
  printZoom,
} from './pageFormat';

/** Polices embarquées en base64 par famille (graisse normale + grasse), pour un
 *  rendu identique et hors-ligne dans le PDF/aperçu. */
const FACES: Record<FontFam, { name: string; regular: [number, string]; bold: [number, string] }> = {
  sans: { name: 'Montserrat', regular: [500, MONTSERRAT_500], bold: [800, MONTSERRAT_800] },
  serif: { name: 'Lora', regular: [400, LORA_400], bold: [700, LORA_700] },
  script: { name: 'Caveat', regular: [400, CAVEAT_400], bold: [700, CAVEAT_700] },
};

/** Pile CSS d'une famille (Georgia en secours si la police ne charge pas). */
const FAM_CSS: Record<FontFam, string> = {
  sans: "'Montserrat', Georgia, serif",
  serif: "'Lora', Georgia, serif",
  script: "'Caveat', 'Lora', Georgia, cursive",
};

function fontFaces(fams: FontFam[]): string {
  return fams
    .flatMap((fam) => {
      const f = FACES[fam];
      return [f.regular, f.bold].map(
        ([weight, b64]) => `
  @font-face { font-family: '${f.name}'; font-weight: ${weight}; font-style: normal;
    src: url(data:font/ttf;base64,${b64}) format('truetype'); }`,
      );
    })
    .join('');
}

/** Montserrat seule : gabarit pro, dont la typographie ne change pas. */
const MONTSERRAT_FACE = fontFaces(['sans']);

/**
 * Politique de sécurité du document (aperçu WebView **et** PDF `expo-print`).
 *
 * Le HTML ne contient que du statique : styles en ligne, polices et photos en
 * `data:`. Tout le reste est interdit — aucun script, aucune connexion réseau,
 * aucune ressource externe. Défense en profondeur : si une valeur non échappée
 * se glissait un jour dans le document, elle ne pourrait ni s'exécuter ni
 * envoyer l'album ailleurs. ⚠️ Ajouter une ressource non `data:` au gabarit
 * exige d'élargir cette règle, sinon elle ne s'affichera pas.
 */
const CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
  "img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\" />";

/** Tronque un texte à `n` mots (pour la légende en pleine page). */
function limitWords(text: string, n: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length <= n ? text.trim() : `${words.slice(0, n).join(' ')}…`;
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptions = {
  style: 'family',
  photoSize: 'medium',
  background: '#f6f1e9',
  frame: 'card',
  liseret: false,
  showPlace: true,
  dateFormat: 'long',
  dateAlign: 'left',
  textAlign: 'center',
  commentVAlign: 'top',
  typeface: 'sans',
  cover: 'classic',
  commentSize: 'large',
  showMap: false,
  photoMaps: false,
  format: 'a4',
  proTextSize: 'normal',
  proTextBold: false,
  proPhotoSize: 'medium',
  proCoverPhoto: true,
  proCoords: false,
  proSummary: true,
  proSummaryEnd: false,
  proAuthor: '',
  proReference: '',
};

/**
 * Mention libre du rapport (auteur, référence) : une ligne, sans caractère de
 * contrôle, longueur bornée. Toujours échappée à l'affichage, jamais posée dans
 * une feuille de style.
 */
function plainLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Garde la valeur si elle fait partie des choix connus, sinon le défaut. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/**
 * Ramène des options d'export de provenance incertaine à des valeurs connues.
 *
 * ⚠️ Sécurité : ces options sont **interpolées telles quelles** dans le
 * `<style>` du HTML (aperçu WebView et PDF). Or elles peuvent venir d'une
 * **sauvegarde reçue d'un tiers** (`parseBackup`) : un `background` du genre
 * `#fff}</style><script>…` injectait un script qui lisait la page — photos,
 * commentaires, lieux — et l'envoyait sur le réseau. Chaque champ est donc
 * restreint à sa liste fermée (couleur = hex à 6 chiffres), toute autre valeur
 * retombant sur le défaut.
 */
export function sanitizeExportOptions(raw: unknown): ExportOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_EXPORT_OPTIONS;
  const align = ['left', 'center', 'right'] as const;
  return {
    style: oneOf(o.style, ['family', 'pro'] as const, d.style),
    photoSize: oneOf(o.photoSize, ['small', 'medium', 'large', 'full'] as const, d.photoSize),
    background:
      typeof o.background === 'string' && /^#[0-9a-f]{6}$/i.test(o.background)
        ? o.background
        : d.background,
    frame: oneOf(o.frame, ['card', 'border', 'polaroid', 'none'] as const, d.frame),
    liseret: typeof o.liseret === 'boolean' ? o.liseret : d.liseret,
    showPlace: typeof o.showPlace === 'boolean' ? o.showPlace : d.showPlace,
    // « Simple + heure » et « Complète » ne sont plus proposés : un réglage
    // enregistré avec l'un d'eux retombe sur sa version sans l'heure.
    dateFormat: oneOf(
      o.dateFormat === 'shortTime' ? 'short' : o.dateFormat === 'full' ? 'long' : o.dateFormat,
      ['dayMonth', 'short', 'long', 'none'] as const,
      d.dateFormat,
    ),
    dateAlign: oneOf(o.dateAlign, align, d.dateAlign),
    textAlign: oneOf(o.textAlign, align, d.textAlign),
    commentVAlign: oneOf(o.commentVAlign, ['top', 'middle', 'bottom'] as const, d.commentVAlign),
    typeface: oneOf(o.typeface, ['sans', 'serif', 'script'] as const, d.typeface),
    commentSize: oneOf(o.commentSize, ['normal', 'large', 'xlarge'] as const, d.commentSize),
    cover: oneOf(o.cover, ['classic', 'scatter', 'filmstrip'] as const, d.cover),
    showMap: typeof o.showMap === 'boolean' ? o.showMap : d.showMap,
    photoMaps: typeof o.photoMaps === 'boolean' ? o.photoMaps : d.photoMaps,
    format: oneOf(o.format, ['a4', '16x21', '16x16'] as const, d.format),
    proTextSize: oneOf(o.proTextSize, ['normal', 'large', 'xlarge'] as const, d.proTextSize),
    proTextBold: typeof o.proTextBold === 'boolean' ? o.proTextBold : d.proTextBold,
    proPhotoSize: oneOf(o.proPhotoSize, ['small', 'medium', 'large'] as const, d.proPhotoSize),
    proCoverPhoto: typeof o.proCoverPhoto === 'boolean' ? o.proCoverPhoto : d.proCoverPhoto,
    proCoords: typeof o.proCoords === 'boolean' ? o.proCoords : d.proCoords,
    proSummary: typeof o.proSummary === 'boolean' ? o.proSummary : d.proSummary,
    proSummaryEnd: typeof o.proSummaryEnd === 'boolean' ? o.proSummaryEnd : d.proSummaryEnd,
    proAuthor: plainLine(o.proAuthor, 60),
    proReference: plainLine(o.proReference, 40),

  };
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\n/g, '<br/>');
}

/** Période couverte par l'album (ex. « mai – juin 2026 »), pour la couverture. */
export function formatRange(photos: Photo[], lang: Lang): string {
  const times = photos.map(photoDate);
  const first = new Date(Math.min(...times));
  const last = new Date(Math.max(...times));
  const monthYear = (d: Date) =>
    d.toLocaleDateString(localeTag(lang), { month: 'long', year: 'numeric' });
  return monthYear(first) === monthYear(last)
    ? monthYear(first)
    : `${monthYear(first)} – ${monthYear(last)}`;
}

/** Vrai si la couleur (hex 6 chiffres) est sombre — pour adapter le texte. */
function isDark(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

interface Item {
  photo: Photo;
  src: string;
  /** Carte à côté de la photo (HTML prêt à poser), vide sinon. */
  map?: MiniMap;
  /** Largeur / hauteur de l'image posée ; absent si inconnu. */
  aspect?: number;
}

/**
 * Bande image d'une photo dans sa page : dimensions de la zone, et placement
 * de la carte (sous la photo en page carrée côte à côte, à côté sinon).
 */
interface Zone {
  w: number;
  h: number;
  below: boolean;
}

const px = (v: number) => `${Math.round(v * 10) / 10}px`;

/**
 * Hauteur que la bande image d'une photo occupe réellement dans sa zone ; 0 si
 * les proportions de la photo sont inconnues.
 */
function zoneNeed(item: Item, zone: Zone): number {
  if (!item.aspect) return 0;
  if (!item.map) return Math.min(zone.h, zone.w / item.aspect);
  if (zone.below) {
    const s = splitBelow(zone.w, zone.h, item.aspect, MAP_GAP);
    return s.photoH + MAP_GAP + s.mapH;
  }
  return splitBeside(zone.w, zone.h, item.aspect, MAP_GAP).h;
}

/** Options de rendu d'une page photo (familial). */
interface PageCtx {
  dateFormat: ExportOptions['dateFormat'];
  showPlace: boolean;
  frame: ExportOptions['frame'];
  lang: Lang;
  /** Aperçu interactif : photos cliquables (liens `comclic-edit://`). */
  interactive: boolean;
  /** Entrées de la page en cours (le fond est commun à toute la page). */
  pageIds?: string[];
  /** Réglages de l'album : gabarits des photos (`fitPhotoHeight`). */
  options: ExportOptions;
}

/**
 * Lien d'édition de l'aperçu : l'entrée touchée puis toutes celles de sa page
 * (un nouveau fond de page remplace celui des voisines). Ids : chiffres,
 * lettres et tirets (cf. `newId`).
 */
function editHref(id: string, pageIds: string[] = [id]): string {
  return `comclic-edit://e/${encodeURIComponent(id)}/${pageIds.map(encodeURIComponent).join(',')}`;
}

/** Attributs d'une page à fond propre : classe + couleurs de ce fond. */
function paintAttrs(bg: string | undefined, frame: ExportOptions['frame']): {
  cls: string;
  style: string;
} {
  return bg ? { cls: ' painted', style: ` style="${themeVars(bg, frame)}"` } : { cls: '', style: '' };
}

/** Commentaire et ligne « lieu · date » d'une photo, tels qu'ils seront posés. */
function captionParts(photo: Photo, ctx: PageCtx): { comment: string; meta: string } {
  const place = ctx.showPlace ? photo.place?.trim() : undefined;
  const date = formatPhotoDate(photoDate(photo), ctx.dateFormat, ctx.lang);
  // Lieu en nom propre, date en minuscules (`metaLine`, commun à Skia).
  return { comment: photo.comment.trim(), meta: metaLine(place, date, ctx.lang) };
}

function figureHtml(
  item: Item,
  variant: '' | 'solo' | 'large',
  ctx: PageCtx,
  zone?: Zone,
  /** Style en ligne de la carte (hauteur de sa bande image, largeur). */
  cardStyle = '',
  /** Légende centrée sous la photo (carte sans cadre plus large que la photo). */
  capCenter = false,
): string {
  const { lang } = ctx;
  const { photo, src, map } = item;
  const { comment, meta } = captionParts(photo, ctx);
  const img = src
    ? `<img src="${src}" />`
    : `<span class="missing">${dict(lang).doc.imageUnavailable}</span>`;
  const caption =
    comment || meta
      ? `<figcaption class="caption${comment ? '' : ' meta-only'}">
          ${comment ? richToHtml(comment, escapeHtml) : ''}
          ${meta ? `<span class="date">${escapeHtml(meta)}</span>` : ''}
        </figcaption>`
      : '';
  // Carte du lieu : partage la bande de la photo (photo à gauche, carte à droite).
  // Proportions connues : photo et carte dimensionnées l'une sur l'autre
  // (`splitBelow` / `splitBeside`, communs à Skia), le bloc centré dans la
  // bande. Sinon, partage fixe de la feuille de style.
  let split = ['', '', ''];
  // Case de la carte : le dessin hors ligne se compose à ses dimensions exactes.
  let mapSize = { w: PAGE_WIDTH * MAP_SHARE, h: 220 };
  if (map && zone && item.aspect) {
    if (zone.below) {
      const s = splitBelow(zone.w, zone.h, item.aspect, MAP_GAP);
      const art = belowMapArt(s.mapW, s.mapH);
      mapSize = { w: s.mapW, h: s.mapH };
      split = [
        '',
        ` style="flex: none; width: 100%; height: ${px(s.photoH)};"`,
        // Carte alignée sur la photo, fond rogné autour du repère plutôt que
        // réduit jusqu'à l'illisible (`belowMapArt`).
        `${map.image ? ' data-z="1"' : ''} style="flex: none; align-self: center; width: ${px(s.mapW)}; height: ${px(s.mapH)}; --mz-w: ${px(art.w)}; --mz-h: ${px(art.h)}; --mz-x: ${px(-art.w / 2)}; --mz-y: ${px(-art.h / 2)};"`,
      ];
    } else {
      const s = splitBeside(zone.w, zone.h, item.aspect, MAP_GAP);
      mapSize = { w: s.mapW, h: s.h };
      split = [
        ' style="align-items: center;"',
        ` style="flex: none; width: ${px(s.photoW)}; height: ${px(s.h)};"`,
        ` style="flex: none; width: ${px(s.mapW)}; height: ${px(s.h)};"`,
      ];
    }
  }
  const ph = map
    ? `<div class="ph split"${split[0]}><div class="ph-photo"${split[1]}>${img}</div><div class="ph-map"${split[2]}>${map.html(mapSize.w, mapSize.h)}</div></div>`
    : `<div class="ph">${img}</div>`;
  const body = ctx.interactive
    ? `<a class="edit" href="${editHref(photo.id, ctx.pageIds)}">${ph}${caption}</a>`
    : `${ph}${caption}`;
  return `
    <figure class="card ${variant}${map ? ' wide' : ''}${capCenter ? ' cap-center' : ''}" id="e-${escapeHtml(photo.id)}"${cardStyle ? ` style="${cardStyle}"` : ''}>
      ${body}
    </figure>`;
}

function pageHtml(
  group: Item[],
  size: PhotoSize,
  solo: boolean,
  pageNo: number,
  ctx: PageCtx,
): string {
  const perPage = PER_PAGE[size];
  // Page d'une seule photo : « large » si c'est la taille choisie, « solo »
  // (agrandie) seulement si la pagination l'a voulu (cf. `AlbumPage.solo`).
  const variant = perPage === 1 ? 'large' : solo ? 'solo' : '';
  const pageCtx = { ...ctx, pageIds: group.map((it) => it.photo.id) };
  // Légendes longues : la photo cède la place (jamais de contenu hors page).
  const box = photoBox(size, ctx.options);
  const target = variant === 'large' ? box.large : variant === 'solo' ? box.solo : box.ph;
  const fit = fitPhotoHeight(group, size, variant, ctx);
  const format = effectiveFormat(ctx.options);
  const sideBySide = variant === '' && size === 'medium' && isSquare(format);
  const zones = group.map((it): Zone => ({
    w: cardWidth(variant, size, format, !!it.map) - framePad(ctx.options.frame, sideBySide)[1],
    h: fit ?? target,
    below: sideBySide,
  }));
  // Moyennes côte à côte (carré) : la bande ne garde que la hauteur dont les
  // photos de la page ont besoin, les deux cartes restant de même hauteur.
  let zoneH = fit ?? target;
  // Sans cadre, la hauteur commune des deux cartes ne se voit pas : chaque
  // bande prend la hauteur de sa propre photo, la légende reste collée dessous
  // (elle flottait loin sous un paysage voisin d'un portrait — retour testeur).
  let ownH: number[] | null = null;
  if (sideBySide) {
    const needs = group.map((it, i) => zoneNeed(it, zones[i]));
    if (needs.every((n) => n > 0)) {
      zoneH = Math.min(zoneH, Math.ceil(Math.max(...needs)));
      if (ctx.options.frame === 'none') {
        // Hauteurs voisines (moins de 10 % d'écart) : bande commune, les deux
        // légendes partent de la même ligne au lieu d'un décalage de quelques
        // points qui passait pour un défaut d'alignement.
        const top = Math.max(...needs);
        const close = Math.min(...needs) >= top * 0.9;
        ownH = needs.map((n) => Math.min(zoneH, Math.ceil(close ? top : n)));
      }
    }
  }
  // Cartes empilées (moyennes hors carré, photo seule, grande) : chaque carte
  // épouse sa photo, en hauteur comme en largeur (`stackLayout`).
  const stack =
    sideBySide || (variant === '' && size === 'small')
      ? null
      : stackLayout(group, size, variant, ctx);
  const figures = group
    .map((item, i) =>
      stack
        ? figureHtml(
            item,
            variant,
            pageCtx,
            { ...zones[i], h: stack[i].h },
            `--ph: ${stack[i].h}px; width: ${px(stack[i].w)};`,
            stack[i].center,
          )
        : ownH
          ? figureHtml(item, variant, pageCtx, { ...zones[i], h: ownH[i] }, `--ph: ${ownH[i]}px;`)
          : figureHtml(item, variant, pageCtx, zones[i]),

    )
    .join('');
  // En taille « petite », les photos s'organisent en grille 2 colonnes — même
  // seule sur sa page, une petite photo garde sa case. Moyennes : en paire
  // (empilées, ou côte à côte et de même hauteur en page carrée).
  const body =
    perPage === 4 && !solo
      ? `<div class="grid4">${figures}</div>`
      : perPage === 2 && !solo
        ? `<div class="pair">${figures}</div>`
        : figures;
  const paint = paintAttrs(pageBackground(group.map((it) => it.photo)), ctx.frame);
  const styles = [
    paint.style ? paint.style.slice(8, -1) : '',
    !stack && zoneH !== target ? `--ph: ${zoneH}px;` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `
    <section class="sheet photos sz-${size}${paint.cls}"${styles ? ` style="${styles}"` : ''}>
      ${body}
      <p class="footer"><span>${pageNo}</span></p>
    </section>`;
}

/**
 * Photo pleine page + légende courte (≤ 15 mots). La photo est montrée
 * **entière** (jamais rognée — une capture d'écran de texte y perdait ses
 * premières lignes), au plus grand dans la page moins une marge égale sur les
 * quatre côtés (`FULL_PAGE`) ; la légende suit juste dessous et le bloc se
 * centre sur la page. Toutes les pleines pages partagent donc le même cadre.
 */
function fullPageHtml(item: Item, ctx: PageCtx): string {
  const { photo, src, map } = item;
  const { lang, options } = ctx;
  const comment = limitWords(photo.comment, 15);
  const img = src
    ? `<img src="${src}" />`
    : `<span class="missing">${dict(lang).doc.imageUnavailable}</span>`;
  // Pleine page : la carte se pose en médaillon dans le coin de la photo.
  const inset = map ? `<div class="full-map">${map.html(FULL_MAP.w, FULL_MAP.h)}</div>` : '';
  // Hauteur laissée à la photo : la page moins les marges et la légende
  // (hauteur estimée, comme `fitPhotoHeight`).
  const spec = TYPE_SPECS[options.typeface];
  const capSize = FULL_PAGE.capSize * spec.captionScale * COMMENT_SCALE[options.commentSize];
  const width = PAGE_WIDTH - 2 * FULL_PAGE.margin;
  const lines = comment
    ? Math.min(
        FULL_PAGE.capMaxLines,
        estimateLines(
          stripMarks(comment),
          capSize,
          spec.caption,
          spec.captionBold || comment.includes('**'),
          width,
        ),
      )
    : 0;
  const capH = lines ? FULL_PAGE.capGap + Math.ceil(lines * capSize * FULL_PAGE.capLine) : 0;
  const maxH = pageHeight(effectiveFormat(options)) - 2 * FULL_PAGE.margin - capH;
  const inner = `<div class="full-box" style="--fh: ${maxH}px;">
        <div class="full-img">${img}${inset}</div>
        ${comment ? `<div class="full-cap">${richToHtml(comment, escapeHtml)}</div>` : ''}
      </div>`;
  const paint = paintAttrs(pageBackground([photo]), ctx.frame);
  return `
    <section class="sheet full-sheet${paint.cls}" id="e-${escapeHtml(photo.id)}"${paint.style}>
      ${ctx.interactive ? `<a class="edit" href="${editHref(photo.id)}">${inner}</a>` : inner}
    </section>`;
}

/** Page de texte seule (intro, dédicace, séparateur…). */
function textPageHtml(item: Photo, pageNo: number, ctx: PageCtx): string {
  const text = escapeHtml(item.comment.trim()).replace(/\n/g, '<br/>');
  const body = `<div class="textpage-body">${text}</div>`;
  const paint = paintAttrs(pageBackground([item]), ctx.frame);
  return `
    <section class="sheet textpage tv-${item.textVAlign ?? 'middle'}${paint.cls}" id="e-${escapeHtml(item.id)}"${paint.style}>
      ${ctx.interactive ? `<a class="edit" href="${editHref(item.id)}">${body}</a>` : body}
      <p class="footer"><span>${pageNo}</span></p>
    </section>`;
}

/**
 * Page A4 en points PDF (72 dpi) : les px CSS correspondent à ces unités,
 * ce qui permet de dimensionner les pages au pixel près. L'unité vh est
 * proscrite : elle dépend de la fenêtre du moteur de rendu, pas de la page,
 * et provoquait pages blanches et chevauchements.
 */
const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
// Hauteur d'une page selon le format : `pageHeight(effectiveFormat(options))`.

/**
 * Aperçu : chaque page posée comme une feuille sur un plan de travail neutre —
 * format exact, fond propre, ombre, écart régulier — pour voir où une page
 * finit et où la suivante commence. Écran seulement : le PDF envoyé est
 * construit sans (`interactive` faux) et garde sa pagination par sauts.
 */
const DESK_GAP = 14;
const deskCss = (pageH: number) => `
  body.desk { background: #cdc7bc; padding: ${DESK_GAP}px ${DESK_GAP}px 2px; }
  body.desk .sheet {
    width: ${PAGE_WIDTH}px; height: ${pageH}px; overflow: hidden;
    background: var(--bg); color: var(--ink);
    margin: 0 0 ${DESK_GAP + 4}px;
    box-shadow: 0 0 0 1px rgba(31,29,26,0.12), 0 3px 12px rgba(31,29,26,0.28);
  }`;

/** Hauteur de la zone image (px) selon la taille choisie. */
/**
 * Hauteur de la bande réservée au commentaire quand il est centré ou aligné en
 * bas (≈ 2 lignes de légende + la ligne date/lieu). En position « haut » aucune
 * bande n'est posée : la légende coule comme avant, rendu strictement identique.
 */
const CAPTION_BANDS: Record<ExportOptions['photoSize'], number> = {
  small: 58,
  medium: 66,
  large: 66,
  full: 0, // la pleine page a son propre bandeau (.full-cap)
};

/**
 * Hauteur qu'occupe déjà une légende d'une ligne. La bande ne coûte donc que la
 * différence, retranchée à la photo : la carte garde sa hauteur et la
 * pagination ne bouge pas (une page en plus casserait le montage).
 */
const CAPTION_BASES: Record<ExportOptions['photoSize'], number> = {
  small: 35,
  medium: 38,
  large: 38,
  full: 0,
};

/**
 * Hauteurs de la zone image en page carrée (16 × 16) : la page n'a que 594
 * unités de haut, les moyennes s'y posent côte à côte (une seule rangée).
 */
const SQUARE_PH: Record<PhotoSize | 'solo', number> = {
  small: 180,
  medium: 370,
  large: 430,
  full: 430, // non utilisé (la pleine page a son propre gabarit)
  // Photo seule sur sa page (long commentaire) : nettement plus grande que
  // côte à côte — c'est la raison d'être de cette page.
  solo: 450,
};

/**
 * Hauteurs **visées** de la zone image (A4, points). Agrandies (retour
 * testeur : « la petite est vraiment petite ») jusqu'à remplir la page quand
 * les légendes tiennent sur une ligne ; au-delà, `fitPhotoHeight` reprend à la
 * photo ce que les légendes demandent, page par page.
 */
const PH_HEIGHTS: Record<PhotoSize | 'solo', number> = {
  small: 240,
  medium: 300,
  large: 570,
  full: 570, // non utilisé (la pleine page a son propre gabarit)
  solo: 620,
};

/**
 * Couleurs d'une page selon son fond, en propriétés CSS (`--ink`…). Posées sur
 * `body` pour le fond de l'album, et **sur la page elle-même** quand elle a son
 * propre fond (`Photo.pageBg`) : un fond sombre éclaircit alors le texte de
 * cette page seulement. Valeurs calculées (hex/rgba), jamais saisies.
 */
function themeVars(bg: string, frame: ExportOptions['frame']): string {
  const dark = isDark(bg);
  const ink = dark ? '#f3efe7' : '#1f1d1a';
  // Cadres à fond blanc : texte sombre quel que soit le fond de page.
  const whiteFrame = frame === 'card' || frame === 'polaroid';
  const vars: Record<string, string> = {
    '--bg': bg,
    '--ink': ink,
    '--muted': mutedInk(bg),
    '--accent': dark ? '#e3a455' : '#b45309',
    '--cap-ink': whiteFrame ? CAPTION_INK : dark ? ink : CAPTION_INK,
    '--meta-ink': !whiteFrame && dark ? META_INK_DARK : META_INK,
    '--full-ink': dark ? ink : CAPTION_INK,
    '--border': dark ? 'rgba(243,239,231,0.55)' : 'rgba(31,29,26,0.4)',
    '--shadow': dark ? 'rgba(0,0,0,0.55)' : 'rgba(0,0,0,0.24)',
  };
  return Object.entries(vars)
    .map(([k, v]) => `${k}: ${v};`)
    .join(' ');
}

const SIZES: PhotoSize[] = ['small', 'medium', 'large'];

/** Hauteurs de photo et légende d'une taille, selon les réglages. */
function photoBox(size: PhotoSize, options: ExportOptions) {
  const spec = TYPE_SPECS[options.typeface];
  const vAlign = options.commentVAlign ?? 'top';
  // Position verticale du commentaire : « haut » = flux d'origine, sans bande.
  const band = vAlign === 'top' ? 0 : CAPTION_BANDS[size];
  const baseSize = size === 'small' ? COMMENT_BASE.small : COMMENT_BASE.other;
  // Bande de position + place d'un commentaire plus grand, prises sur la photo.
  const shrink =
    (band ? band - CAPTION_BASES[size] : 0) +
    commentShrink(baseSize, options.typeface, options.commentSize);
  const captionSize =
    Math.round(baseSize * spec.captionScale * COMMENT_SCALE[options.commentSize] * 10) / 10;
  // Format moins haut que l'A4 : la hauteur perdue est prise sur les photos —
  // partagée entre les deux rangées (petite, moyenne), entière pour une photo
  // seule sur sa page (grande, agrandie).
  const format = effectiveFormat(options);
  const cut = heightCut(format);
  // Page carrée : hauteurs propres (moyennes côte à côte, cf. `.fmt-square`).
  const square = isSquare(format);
  const H = square ? SQUARE_PH : PH_HEIGHTS;
  const lost = (rows: number) => (square ? 0 : Math.round(cut / rows));
  return {
    band,
    captionSize,
    vAlign,
    ph: H[size] - lost(size === 'large' ? 1 : 2) - shrink,
    solo: H.solo - lost(1) - shrink,
    large: H.large - lost(1) - shrink,
  };
}

/** Marges d'une carte selon l'encadrement (`frameCss`) : verticales, horizontales. */
const FRAME_PAD: Record<ExportOptions['frame'], [number, number]> = {
  card: [20, 20],
  border: [24, 24],
  polaroid: [32, 28],
  none: [0, 0],
};

/**
 * Page carrée, moyennes côte à côte : marges de la feuille, écart entre les
 * deux cartes et marge intérieure du cadre resserrés (`SQUARE_TRIM` retranché
 * de chaque côté du cadre), au profit des photos — retour testeur : trop de
 * cadre et de marge autour d'une photo accompagnée de sa carte.
 */
const SQUARE_SIDE = 18;
const SQUARE_GAP = 12;
const SQUARE_TRIM = 4;
/** Marge intérieure d'une carte en page carrée côte à côte, selon l'encadrement. */
const SQUARE_CARD_PAD: Record<ExportOptions['frame'], string> = {
  card: `${10 - SQUARE_TRIM}px`,
  border: `${10 - SQUARE_TRIM}px`,
  polaroid: `${14 - SQUARE_TRIM}px ${14 - SQUARE_TRIM}px ${18 - SQUARE_TRIM}px`,
  none: '0',
};

/** Largeur utile d'une page photo (595 moins les marges de `.sheet`). */
const SHEET_INNER = PAGE_WIDTH - 2 * 28;

/** Marges d'une carte (verticales, horizontales), resserrées côte à côte en carré. */
function framePad(frame: ExportOptions['frame'], sideBySide: boolean): number[] {
  const trim = sideBySide && frame !== 'none' ? 2 * SQUARE_TRIM : 0;
  return FRAME_PAD[frame].map((v) => v - trim);
}

/** Largeur de la carte d'une photo selon son gabarit (cf. feuille de style). */
function cardWidth(
  variant: '' | 'solo' | 'large',
  size: PhotoSize,
  format: PageFormat,
  hasMap: boolean,
): number {
  const square = isSquare(format);
  if (variant === 'solo') {
    return square ? PAGE_WIDTH - 2 * SQUARE_SIDE : SHEET_INNER;
  }
  if (variant === '' && size === 'small' && !hasMap) return (SHEET_INNER - 12) / 2;
  if (variant === '' && size === 'medium' && square) {
    return (PAGE_WIDTH - 2 * SQUARE_SIDE - SQUARE_GAP) / 2;
  }
  return SHEET_INNER;
}
/**
 * Lignes estimées de la légende d'une photo dans une carte de largeur `cardW` :
 * commentaire, puis ligne « lieu · date ».
 */
function captionLines(
  item: Item,
  cardW: number,
  size: PhotoSize,
  sideBySide: boolean,
  ctx: PageCtx,
): { comment: number; meta: number } {
  const { options } = ctx;
  const box = photoBox(size, options);
  const spec = TYPE_SPECS[options.typeface];
  const padH = framePad(options.frame, sideBySide)[1];
  const { comment, meta } = captionParts(item.photo, ctx);
  const width = cardW - padH - 8;
  return {
    comment: comment
      ? estimateLines(
          stripMarks(comment),
          box.captionSize,
          spec.caption,
          spec.captionBold || comment.includes('**'),
          width,
        )
      : 0,
    meta: meta
      ? estimateLines(meta, META_SIZE * spec.dateScale, spec.date, spec.captionBold, width)
      : 0,
  };
}

/** Hauteur d'une carte hors photo : marges du cadre + légende (estimée). */
function cardExtra(
  item: Item,
  cardW: number,
  size: PhotoSize,
  sideBySide: boolean,
  ctx: PageCtx,
): number {
  const { options } = ctx;
  const box = photoBox(size, options);
  const spec = TYPE_SPECS[options.typeface];
  const padV = framePad(options.frame, sideBySide)[0];
  const lines = captionLines(item, cardW, size, sideBySide, ctx);
  if (!lines.comment && !lines.meta) return padV;
  const metaH = 4 + META_SIZE * spec.dateScale * 1.3;
  const text = lines.comment * box.captionSize * spec.lineHeight + (lines.meta ? metaH : 0);
  // La bande de position du commentaire ne vaut que s'il y a un commentaire :
  // sous une photo qui n'a que sa date, elle laissait un vide (retour testeur).
  return padV + 10 + Math.max(lines.comment ? box.band : 0, text);
}

/** Une moyenne empilée peut dépasser sa hauteur visée de ce facteur. */
const STACK_GROW = 1.3;
/** Largeur minimale d'une carte qui épouse sa photo (place de la légende). */
const HUG_MIN = 300;

/**
 * Cartes **empilées** d'une page (moyennes hors carré, photo seule, grande) :
 * hauteur de la bande image et largeur de chaque carte.
 *
 * - Hauteur : chaque photo reçoit ce dont elle a besoin (`zoneNeed`), dans la
 *   limite de la place que laissent les légendes ; ce qu'un paysage accompagné
 *   de sa carte n'utilise pas revient au portrait voisin. Plus de bande vide
 *   au-dessus et au-dessous d'une photo, plus de portrait réduit à une vignette.
 * - Largeur : la carte se resserre sur la photo (et sa carte de lieu) tant que
 *   la légende n'y prend pas une ligne de plus — un portrait ne flotte plus
 *   dans un cadre blanc de toute la largeur de la page (retour testeur).
 *
 * Rend `null` si les proportions d'une photo sont inconnues : gabarit fixe.
 */
function stackLayout(
  group: Item[],
  size: PhotoSize,
  variant: '' | 'solo' | 'large',
  ctx: PageCtx,
): { h: number; w: number; center: boolean }[] | null {
  if (group.some((it) => !it.aspect)) return null;
  const { options } = ctx;
  const format = effectiveFormat(options);
  const box = photoBox(size, options);
  const target = variant === 'large' ? box.large : variant === 'solo' ? box.solo : box.ph;
  const cap = variant === '' ? Math.round(target * STACK_GROW) : target;
  const padH = framePad(options.frame, false)[1];
  const full = group.map((it) => cardWidth(variant, size, format, !!it.map));
  const fixed = group.map((it, i) => cardExtra(it, full[i], size, false, ctx));
  const room = pageHeight(format) - 72 - 10;
  let left = room - 16 * (group.length - 1) - fixed.reduce((a, b) => a + b, 0);
  const needs = group.map((it, i) => zoneNeed(it, { w: full[i] - padH, h: cap, below: false }));
  // Partage : les photos les moins hautes d'abord, le reste aux autres.
  const heights = needs.map(() => 0);
  const order = needs.map((_, i) => i).sort((a, b) => needs[a] - needs[b]);
  order.forEach((i, k) => {
    const h = Math.max(MIN_PHOTO_H, Math.floor(Math.min(needs[i], left / (order.length - k))));
    heights[i] = h;
    left -= h;
  });
  return group.map((it, i) => {
    const h = heights[i];
    const zw = full[i] - padH;
    const aspect = it.aspect!;
    let blockW = Math.min(zw, h * aspect);
    if (it.map) {
      const s = splitBeside(zw, h, aspect, MAP_GAP);
      blockW = s.photoW + MAP_GAP + s.mapW;
    }
    const exact = Math.ceil(blockW) + padH;
    const hug = Math.max(HUG_MIN, exact);
    if (hug >= full[i]) return { h, w: full[i], center: false };
    const wide = captionLines(it, full[i], size, false, ctx);
    const fitsIn = (w: number) => {
      const tight = captionLines(it, w, size, false, ctx);
      return tight.comment === wide.comment && tight.meta <= 1;
    };
    // Sans cadre, rien ne matérialise la carte : la légende s'aligne sur le
    // bord de la photo quand elle y tient, et se centre sous elle sinon —
    // elle partait du bord gauche de la page, loin de sa photo (retour testeur).
    const bare = options.frame === 'none';
    if (bare && fitsIn(exact)) return { h, w: exact, center: false };
    if (fitsIn(hug)) return { h, w: hug, center: bare };
    return { h, w: full[i], center: bare };
  });
}

/** Plus petite hauteur de photo consentie à une légende très longue. */
const MIN_PHOTO_H = 90;

/**
 * Hauteur de photo d'une page quand ses légendes ne laissent pas la place à la
 * hauteur visée (`photoBox`) : la page a une hauteur fixe, un contenu trop haut
 * serait coupé. Hauteur des légendes **estimée** (`estimateLines`, comme le
 * titre de couverture) d'après la largeur de la carte. Rend `null` si la
 * hauteur visée tient — cas courant, le HTML reste alors sans surcharge.
 */
function fitPhotoHeight(
  group: Item[],
  size: PhotoSize,
  variant: '' | 'solo' | 'large',
  ctx: PageCtx,
): number | null {
  const { options } = ctx;
  const box = photoBox(size, options);
  const target = variant === 'large' ? box.large : variant === 'solo' ? box.solo : box.ph;
  const format = effectiveFormat(options);
  const grid = variant === '' && size === 'small';
  const sideBySide = variant === '' && size === 'medium' && isSquare(format);
  const fixed = group.map((it) =>
    cardExtra(it, cardWidth(variant, size, format, !!it.map), size, sideBySide, ctx),
  );

  // Rangées de la page : hauteur fixe de chacune, écarts entre elles.
  let rows: number[];
  let gaps: number;
  if (grid) {
    const slots = wideSlots(
      group.map((it) => it.photo),
      new Set(group.filter((it) => it.map).map((it) => it.photo.id)),
    );
    const byRow = new Map<number, number>();
    slots.forEach(([slot], i) => {
      const r = Math.floor(slot / 2);
      byRow.set(r, Math.max(byRow.get(r) ?? 0, fixed[i] + 4));
    });
    rows = [...byRow.values()];
    gaps = 12 * (rows.length - 1);
  } else if (sideBySide) {
    rows = [Math.max(...fixed)];
    gaps = 0;
  } else {
    rows = fixed;
    gaps = 16 * (rows.length - 1);
  }
  // Marges de la feuille (24 + 48) et marge de sûreté (inclinaison du polaroïd,
  // erreur d'estimation).
  const room = pageHeight(format) - 72 - 10;
  const fit = Math.floor((room - gaps - rows.reduce((a, b) => a + b, 0)) / rows.length);
  return fit >= target ? null : Math.max(MIN_PHOTO_H, fit);
}

/**
 * Hauteurs d'une taille de photo, sous `.sz-<taille>` : depuis la taille par
 * photo (aperçu), des pages de tailles différentes cohabitent dans un album.
 * `--ph` (posée sur la feuille par `pageHtml`) abaisse la hauteur d'une page
 * aux légendes longues.
 */
function sizeCss(size: PhotoSize, options: ExportOptions): string {
  const { band, captionSize, vAlign, ph, solo, large } = photoBox(size, options);
  const z = `.sz-${size}`;
  return `
  ${z} .card { margin-bottom: ${size === 'small' ? 12 : 16}px; }
  ${z} .ph { height: var(--ph, ${ph}px); }
  ${z} .card.solo .ph { height: var(--ph, ${solo}px); }
  ${z} .card.large .ph { height: var(--ph, ${large}px); }
  ${z} .caption { font-size: ${captionSize}px; }
  ${
    size === 'medium'
      ? `/* Page carrée : carte SOUS la photo. Hauteurs explicites, calculées sur
     celle de la case — jamais de partage en flex ni de % : en colonne, la
     photo (min-height: auto) gardait toute la hauteur et la carte s'écrasait
     en un filet blanc sous les portraits (son seul liseré), en un ruban sous
     les paysages. */
  .fmt-square ${z} .card:not(.solo) .ph.split .ph-photo {
    flex: none; width: 100%;
    height: calc((var(--ph, ${ph}px) - ${MAP_GAP}px) * ${1 - MAP_SHARE_BELOW});
  }
  .fmt-square ${z} .card:not(.solo) .ph.split .ph-map {
    flex: none; width: 100%;
    height: calc((var(--ph, ${ph}px) - ${MAP_GAP}px) * ${MAP_SHARE_BELOW});
  }`
      : ''
  }
  ${
    band
      ? `${z} .caption {
    min-height: ${band}px; display: flex; flex-direction: column;
    justify-content: ${vAlign === 'middle' ? 'center' : 'flex-end'};
  }
  ${z} .caption.meta-only { min-height: 0; }`
      : ''
  }`;
}

/**
 * Construit la feuille de style du mini album à partir des options :
 * hauteurs fixes uniquement (jamais de flex vertical), pour que le contenu
 * ne déborde jamais sur la page suivante. Couleurs en variables (`themeVars`),
 * hauteurs par taille (`sizeCss`).
 */
function buildStyles(options: ExportOptions): string {
  // Couverture et page de fin : sur le fond de l'album (variables du `body`).
  const dark = isDark(options.background);
  // Typographie : une famille par rôle (titre, légende, texte long, date).
  const spec = TYPE_SPECS[options.typeface];
  const fam = (f: FontFam) => FAM_CSS[f];
  const regular = (f: FontFam) => FACES[f].regular[0];
  const bold = (f: FontFam) => FACES[f].bold[0];
  const commentScale = COMMENT_SCALE[options.commentSize];
  // Format de page : hauteur des pages, et hauteur perdue sur l'A4 que les
  // gabarits verticaux (couverture, pleine page, fin) retranchent.
  const format = effectiveFormat(options);
  const pageH = pageHeight(format);
  const cut = heightCut(format);
  const captionWeight = spec.captionBold ? bold(spec.caption) : regular(spec.caption);

  // Encadré : les cadres à fond blanc gardent un texte sombre (`--cap-ink`) ;
  // les cadres transparents (bordure, sans cadre) prennent celui de la page.
  let frameCss = '';
  switch (options.frame) {
    case 'card':
      frameCss = `
        .card { background: #fff; border-radius: 16px; padding: 10px;
          box-shadow: 0 8px 22px var(--shadow); }
        .ph { border-radius: ${PHOTO_RADIUS.card}px; }`;
      break;
    case 'border':
      frameCss = `
        .card { border: 2px solid var(--border); border-radius: 16px; padding: 10px; }
        .ph { border-radius: ${PHOTO_RADIUS.border}px; }`;
      break;
    case 'polaroid':
      // Cadre blanc épais, façon scrapbook. Les photos empilées (2 ou 4/page)
      // sont légèrement inclinées en alternance ; les photos seules (grande
      // taille ou page « solo ») restent DROITES et centrées.
      frameCss = `
        .card { background: #fff; border-radius: 3px; padding: 14px 14px 18px;
          box-shadow: 0 10px 24px var(--shadow); }
        .card:not(.large):not(.solo):nth-of-type(odd) { transform: rotate(-1.4deg); }
        .card:not(.large):not(.solo):nth-of-type(even) { transform: rotate(1.1deg); }
        .card.large, .card.solo { transform: none; margin-left: auto; margin-right: auto; }
        .ph { border-radius: ${PHOTO_RADIUS.polaroid}px; }`;
      break;
    case 'none':
      frameCss = `
        .card { padding: 0; }
        .ph { border-radius: ${PHOTO_RADIUS.none}px; }`;
      break;
  }

  return `
  ${fontFaces(famsUsed(options.typeface))}
  /* iOS agrandit d'office les petits textes d'une page réduite à l'écran
     (« text autosizing ») : l'aperçu ne montrait plus les vraies tailles. */
  html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
  * {
    box-sizing: border-box;
    /* Indispensable : sans cela, le moteur d'impression iOS supprime les
       couleurs de fond et les ombres du PDF. */
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact;
  }
  body {
    ${themeVars(options.background, options.frame)}
    margin: 0; background: var(--bg); color: var(--ink);
    font-family: ${fam(spec.meta)}; font-weight: ${regular(spec.meta)};
  }
  figure { margin: 0; }
  /* Pas de hauteur imposée : le contenu (dimensionné en px, total < page)
     s'arrête avant le bas, et le saut de page force la suite. */
  .sheet { padding: 24px 28px 0; page-break-after: always; }
  .sheet:last-of-type { page-break-after: auto; }
  /* Page à fond propre : hauteur de page exacte, pour que la couleur la
     couvre jusqu'en bas (le fond du body reste celui de l'album). */
  .sheet.painted { height: ${pageH}px; overflow: hidden; background: var(--bg); color: var(--ink); }
  .footer {
    display: flex; justify-content: center; align-items: center;
    margin: 6px 4px 0; font-size: 11px; letter-spacing: 0.5px; opacity: 0.75;
    font-family: ${fam(spec.date)}; font-weight: ${regular(spec.date)};
    color: var(--ink);
  }
  .card.cap-center .caption, .card.cap-center .caption .date { text-align: center; }
  /* Aperçu : chaque photo est un lien interne (comclic-edit://) que l'app
     intercepte — aucun script dans la page. Absent du PDF. */
  a.edit { display: block; color: inherit; text-decoration: none; }

  /* --- 1ère de couverture (titre + année + montage, façon carnet) --- */
  /* Couverture classique : feuille de la hauteur de la page, en colonne. La
     photo garde sa hauteur d'origine (flex-basis) mais cède ce qu'il faut à un
     titre long ou coupé sur plusieurs lignes — mesuré, pas estimé : la page ne
     déborde jamais. */
  .cover {
    position: relative; height: ${pageH}px; padding: 62px 46px 60px; text-align: center;
    display: flex; flex-direction: column;
  }
  .crop { position: absolute; width: 22px; height: 22px; border: 0 solid var(--ink); }
  .crop.tl { top: 26px; left: 26px; border-top-width: 1.5px; border-left-width: 1.5px; }
  .crop.tr { top: 26px; right: 26px; border-top-width: 1.5px; border-right-width: 1.5px; }
  .crop.bl { bottom: 26px; left: 26px; border-bottom-width: 1.5px; border-left-width: 1.5px; }
  .crop.br { bottom: 26px; right: 26px; border-bottom-width: 1.5px; border-right-width: 1.5px; }
  .cover-kicker {
    margin: 14px 0 0; font-family: "Courier New", monospace;
    font-size: 12px; letter-spacing: 5px; color: var(--accent); font-weight: 700;
  }
  .cover-title {
    margin: 16px 0 0; font-family: ${fam(spec.title)};
    font-weight: ${bold(spec.title)}; font-size: ${58 * spec.titleScale}px; line-height: 1.04;
    letter-spacing: 0.5px; color: var(--ink);
  }

  /* --- Couvertures montées (pêle-mêle, grille) : gabarit calculé dans
     albumStyle.ts, posé en absolu pour coller au rendu Skia --- */
  .cover-abs { position: relative; height: ${pageH}px; padding: 0; overflow: hidden; }
  .cv-head {
    position: absolute; top: ${SCATTER_TITLE.top}px;
    left: ${SCATTER_TITLE.side}px; right: ${SCATTER_TITLE.side}px; text-align: center;
  }
  .cover-abs .cover-title { margin: 0; font-size: ${SCATTER_TITLE.size * spec.titleScale}px; }
  .grid-head .cover-title { font-size: ${GRID.titleSize * spec.titleScale}px; }
  .pola {
    position: absolute; margin: 0; background: #fff; border-radius: 2px;
    padding: ${POLAROID.pad}px ${POLAROID.pad}px ${POLAROID.bottom}px;
    box-shadow: 0 6px 16px rgba(0, 0, 0, ${dark ? '0.55' : '0.26'});
  }
  .pola img, .cell img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .cell { position: absolute; overflow: hidden; background: rgba(31,29,26,0.08); }
  .cover-hero {
    flex: 0 1 ${470 - cut}px; min-height: 120px; margin: 40px 0 0; overflow: hidden;
    border: 6px solid #fff; box-shadow: 0 8px 22px rgba(0, 0, 0, ${dark ? '0.55' : '0.22'});
  }
  .cover-hero img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .cover-foot {
    display: flex; justify-content: space-between; align-items: center;
    margin: 42px 6px 0; font-family: 'Montserrat', Georgia, serif;
    font-size: 11px; letter-spacing: 2px; text-transform: uppercase; color: var(--muted);
  }
  .cover-foot .reg {
    width: 16px; height: 16px; border-radius: 50%; border: 1.5px solid var(--accent);
  }

  /* --- Pages photo : hauteurs fixes (par taille, cf. sizeCss) --- */
  /* Photos centrées sur la page, quelle que soit leur taille : la feuille a la
     hauteur exacte de la page, le bloc de photos s'y centre entre le haut et
     le numéro (posé en pied, hors du flux). La hauteur fixe garantit qu'aucun
     contenu ne glisse sur la page suivante (cf. tailles de sizeCss). */
  .sheet.photos {
    height: ${pageH}px; overflow: hidden; position: relative;
    padding: 36px 28px 36px;

    display: flex; flex-direction: column; justify-content: center;
  }
  .sheet.photos > .card:last-of-type, .pair > .card:last-of-type { margin-bottom: 0; }
  /* Carte resserrée sur sa photo (largeur en ligne, cf. stackLayout) : centrée. */
  .sheet.photos > .card, .pair > .card { margin-left: auto; margin-right: auto; max-width: 100%; }
  .sheet.photos .footer { position: absolute; left: 0; right: 0; bottom: 22px; margin: 0; }
  .card.solo, .card.large { margin-left: auto; margin-right: auto; width: 100%; }
  /* Grille des petites : une rangée incomplète se centre aussi. */
  .grid4 { display: flex; flex-wrap: wrap; gap: 12px; justify-content: center; }

  /* --- Page carrée (16 × 16) : photos moyennes côte à côte, la carte sous la
     photo (une colonne n'a pas la largeur de les mettre côte à côte), couverture
     classique resserrée. Mêmes cases que Skia (gridFor, carte dessous). --- */
  .fmt-square .sheet.photos.sz-medium {
    padding-left: ${SQUARE_SIDE}px; padding-right: ${SQUARE_SIDE}px;
  }
  /* Les deux cartes d'une page ont la même hauteur (stretch) : avec un
     commentaire d'un seul côté, elles sortaient décalées en haut et en bas. */
  .fmt-square .sz-medium .pair {
    display: flex; flex-direction: row; align-items: stretch; justify-content: center;
    gap: ${SQUARE_GAP}px;
  }
  .fmt-square .sz-medium .pair > .card {
    flex: 0 1 calc(50% - ${SQUARE_GAP / 2}px); margin-bottom: 0;
  }
  /* Photo seule : toute la largeur de la page (pas le plafond de 460 de l'A4). */
  .fmt-square .card.solo { max-width: none; }
  .fmt-square .sz-medium .card:not(.solo) .ph.split { flex-direction: column; }
  .fmt-square .cover { padding-top: 40px; }
  .fmt-square .cover-hero { margin-top: 24px; flex-basis: ${470 - cut + 54}px; }
  .fmt-square .cover-foot { margin-top: 22px; }
  .grid4 .card { width: calc(50% - 6px); margin-bottom: 4px; }
  ${frameCss}
  /* Après frameCss : cadre resserré des moyennes côte à côte (page carrée). */
  .fmt-square .sz-medium .pair > .card { padding: ${SQUARE_CARD_PAD[options.frame]}; }
  /* Case photo sans fond : une photo qui n'a pas les proportions de sa case
     (portrait dans une case horizontale…) se pose au centre, sur le fond de
     la carte ou de la page. Un aplat gris comblait le vide et salissait la
     mise en page. L'image prend sa taille réelle (bornée par la case) : les
     coins arrondis tombent sur la photo elle-même. */
  .ph {
    overflow: hidden;
    display: flex; align-items: center; justify-content: center;
  }
  .ph img {
    width: auto; height: auto; max-width: 100%; max-height: 100%;
    display: block; border-radius: inherit;
  }
  .card.solo .ph img { object-fit: contain; }
  .card.large .ph img { object-fit: contain; }
  .missing { color: var(--muted); font-style: italic; font-size: 13px; }
  /* Commentaire aligné selon « Alignement des textes » (la date/lieu garde
     son propre réglage, cf. .caption .date). */
  .caption {
    margin: 8px 4px 2px; line-height: ${spec.lineHeight};
    text-align: ${options.textAlign};
    font-family: ${fam(spec.caption)}; font-weight: ${captionWeight};
    color: var(--cap-ink);
  }
  ${SIZES.map((size) => sizeCss(size, options)).join('')}
  .caption strong, .full-cap strong { font-weight: ${bold(spec.caption)}; }
  .caption u, .meta u, .full-cap u { text-decoration: underline; }
  /* Lieu · date : dans la typographie du texte choisie (spec.date). */
  .caption .date {
    display: block; margin-top: 4px; font-size: ${Math.round(META_SIZE * spec.dateScale * 10) / 10}px;
    line-height: 1.3; text-align: ${options.dateAlign ?? 'left'};
    font-family: ${fam(spec.date)};
    letter-spacing: ${spec.date === 'script' ? 0.2 : 0.6}px;
    font-weight: ${spec.captionBold ? bold(spec.date) : regular(spec.date)};
    color: var(--meta-ink);
  }

  /* --- Photo pleine page : entière, marge égale, bloc centré (FULL_PAGE) ---
     Feuille de hauteur fixe : le centrage en flex y est sûr, comme pour les
     pages photo. La photo prend sa taille réelle bornée par le cadre (en px,
     jamais en %) : son conteneur l'épouse, le médaillon tombe dans son coin. */
  .full-sheet {
    height: ${pageH}px; padding: 0; overflow: hidden; page-break-after: always;
    display: flex; align-items: center; justify-content: center;
  }
  .full-sheet:last-of-type { page-break-after: auto; }
  .full-box { display: flex; flex-direction: column; align-items: center; }
  .full-img { position: relative; overflow: hidden; line-height: 0; }
  .full-img > img {
    display: block; width: auto; height: auto;
    max-width: ${PAGE_WIDTH - 2 * FULL_PAGE.margin}px; max-height: var(--fh);
  }
  .full-cap {
    margin-top: ${FULL_PAGE.capGap}px; max-width: ${PAGE_WIDTH - 2 * FULL_PAGE.margin}px;
    font-size: ${Math.round(FULL_PAGE.capSize * spec.captionScale * commentScale * 10) / 10}px;
    line-height: ${FULL_PAGE.capLine};
    text-align: center; color: var(--full-ink);
    font-family: ${fam(spec.caption)}; font-weight: ${captionWeight};
  }

  /* --- Page de texte seule (texte centré verticalement sur la page) --- */
  .textpage {
    position: relative; height: ${pageH}px; padding: 90px 60px;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    page-break-after: always;
  }
  .textpage:last-of-type { page-break-after: auto; }
  /* Position du texte choisie dans l'aperçu (milieu par défaut). */
  .textpage.tv-top { justify-content: flex-start; }
  .textpage.tv-bottom { justify-content: flex-end; }
  .textpage .footer { position: absolute; left: 0; right: 0; bottom: 30px; margin: 0; }
  .textpage a.edit { width: 100%; }
  .textpage-body {
    font-family: ${fam(spec.text)}; font-size: 21px; line-height: 1.6;
    color: var(--ink); text-align: ${options.textAlign}; white-space: pre-wrap;
  }

  /* --- Page de fin --- */
  .end {
    position: relative; height: ${pageH}px;
    text-align: center; padding-top: ${330 - Math.round(cut / 2)}px;
  }
  .end .orn { font-size: 22px; color: var(--accent); margin: 0; }
  .end h2 {
    font-family: ${fam(spec.title)}; font-weight: ${bold(spec.title)};
    font-size: 26px; margin: 12px 0 6px; color: var(--ink);
  }
  .end p { color: var(--muted); font-size: ${Math.round(13 * spec.dateScale * 10) / 10}px; margin: 0;
    font-family: ${fam(spec.date)}; }
  /* « Powered by ComClic » : police des dates, mais plus grand et à pleine encre sur le
     fond de la page (l'encre des légendes, foncée, s'y perdait sur un fond sombre). */
  .end .credit {
    position: absolute; left: 0; right: 0; bottom: 30px;
    font-family: ${fam(spec.meta)}; font-weight: ${regular(spec.meta)};
    font-size: ${END_CREDIT_SIZE}px; letter-spacing: 0.8px;
    color: ${isDark(options.background) ? META_INK_DARK : META_INK};
  }
  ${CREDIT_LOGO_CSS}

  /* --- Carte à côté d'une photo (MAP_SHARE / MAP_GAP / FULL_MAP d'albumMap.ts) --- */
  .grid4 .card.wide { width: 100%; }
  .ph.split {
    display: flex; gap: ${MAP_GAP}px; background: transparent;
    align-items: stretch; justify-content: center;
  }
  .ph-photo {
    flex: ${1 - MAP_SHARE} 1 0; min-width: 0; height: 100%; overflow: hidden;
    display: flex; align-items: center; justify-content: center;
    border-radius: inherit;
  }
  /* La carte prend les coins arrondis de la photo (hérités de .ph). */
  .ph-map {
    flex: ${MAP_SHARE} 1 0; min-width: 0; position: relative; overflow: hidden; height: 100%;
    border-radius: inherit;
  }
  /* Sélecteurs plus précis que .card.large .ph img et le liseré (.ph img) :
     la carte se cadre toujours « cover », sans bordure. */
  .card .ph .ph-map img.mapimg, .ph-map svg.mm, .full-img .full-map img.mapimg, .full-map svg.mm {
    position: absolute; left: 0; top: 0; width: 100%; height: 100%;
    max-width: none; max-height: none; object-fit: cover;
    border: 0; border-radius: 0; box-shadow: none;
  }
  /* Carte sous la photo : fond à taille imposée, centré sur le repère. */
  .card .ph .ph-map[data-z] img.mapimg, .ph-map[data-z] svg.mm {
    left: 50%; top: 50%; width: var(--mz-w); height: var(--mz-h);
    margin: var(--mz-y) 0 0 var(--mz-x);
  }
  .mpin { position: absolute; left: 50%; top: 50%; margin: -30px 0 0 -12px; }
  .full-map {
    position: absolute; right: ${FULL_MAP.margin}px; bottom: ${FULL_MAP.margin}px;
    width: ${FULL_MAP.w}px; height: ${FULL_MAP.h}px; overflow: hidden;
    outline: ${FULL_MAP.border}px solid #fff; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
  }

  /* --- Carte des lieux : un SVG pleine page (cf. albumMap.ts) --- */
  .mappage { padding: 0; height: ${pageH}px; overflow: hidden; }
  .mappage svg { display: block; }
  ${
    options.liseret
      ? `/* Liseré BLANC (option additive) autour de CHAQUE photo : l'image prend
            sa taille réelle et porte une bordure blanche + une légère ombre pour
            rester visible sur tout fond. overflow:visible pour ne pas rogner
            l'ombre. Se combine avec n'importe quel support. */
         .ph, .ph-photo { background: transparent; overflow: visible; }
         .ph img { width: auto; height: auto; max-width: 100%; max-height: 100%;
           box-sizing: border-box; border-radius: ${LISERET.radius}px;
           border: ${LISERET.width}px solid #ffffff;
           box-shadow: 0 2px 8px var(--shadow); }
         /* La carte d'une photo porte le même liseré que la photo. */
         .ph-map { box-sizing: border-box; border-radius: ${LISERET.radius}px;
           border: ${LISERET.width}px solid #ffffff;
           box-shadow: 0 2px 8px var(--shadow); }`
      : ''
  }
`;
}

/**
 * Construit le HTML complet du mini album (couverture, pages photo, page de
 * fin), avec les images intégrées en base64. Réutilisé tel quel par l'aperçu
 * (WebView) et par la génération PDF, pour que l'aperçu soit fidèle au rendu.
 */
export async function buildAlbumHtml(
  photos: Photo[],
  title: string,
  options: ExportOptions,
  coverPhotoId?: string,
  lang: Lang = 'fr',
  scatterIds?: string[],
  /** Aperçu : photos cliquables pour régler taille et fond (jamais dans le PDF). */
  interactive = false,
): Promise<string> {
  // Point d'entrée unique du HTML (familial ET pro) : les réglages et la langue
  // y sont filtrés une fois pour toutes avant d'être interpolés dans le
  // document (cf. `sanitizeExportOptions`).
  options = sanitizeExportOptions(options);
  if (!SUPPORTED.includes(lang)) lang = 'fr';
  // Apostrophes d'élision rétablies à l'affichage (« d un » → « d’un »),
  // commentaires et pages de texte ; le texte enregistré n'est pas touché.
  photos = photos.map((p) => (p.comment ? { ...p, comment: fixElisions(p.comment, lang) } : p));
  // Budget adaptatif : plus il y a de photos, plus on réduit chacune pour que le
  // PDF final reste transmissible (cible ~10 Mo). À 1600 px / q0.72 une photo
  // pèse ~0,3 Mo, donc ~3 Mo pour 9 photos (contre ~190 Mo en original brut).
  const count = photos.filter((p) => p.kind !== 'text').length;
  const maxEdge = count > 30 ? 1024 : count > 15 ? 1280 : 1600;
  const quality = count > 30 ? 0.68 : 0.72;

  const items: Item[] = await Promise.all(
    photos.map(async (photo) => {
      if (photo.kind === 'text' || !photo.uri) return { photo, src: '' };
      try {
        const image = await readPrintImage(photo.uri, maxEdge, quality);
        const aspect = image.width > 0 && image.height > 0 ? image.width / image.height : undefined;
        return { photo, src: `data:image/jpeg;base64,${image.base64}`, aspect };
      } catch {
        return { photo, src: '' };
      }
    }),
  );

  // Rendu professionnel : gabarit sobre (fond blanc, photos numérotées, lieu +
  // description). Réglages honorés en pro : encadrement, format et position de
  // la date, alignement des pages de texte. Le reste reste imposé.
  if (options.style === 'pro') {
    return buildProDocument(items, title, options, lang, interactive, coverPhotoId);
  }

  // Cartes à côté des photos : images Apple Plans (créées une fois, gardées
  // sur le téléphone), sinon carte stylisée hors ligne.
  const mapIds = options.photoMaps ? mapPhotoIds(photos) : new Set<string>();
  if (mapIds.size) {
    const images = await mapImagesFor(photos, mapIds);
    for (const it of items) {
      if (!mapIds.has(it.photo.id)) continue;
      const uri = images.get(it.photo.id);
      let b64: string | null = null;
      if (uri) {
        try {
          b64 = await readPrintBase64(uri, 1200, 0.8);
        } catch {
          b64 = null;
        }
      }
      it.map = miniMapHtml(it.photo, b64, options.typeface, lang);
    }
  }

  // Les pages de texte ne comptent pas comme des photos (couverture, année).
  const photoEntries = photos.filter((p) => p.kind !== 'text');
  const range = photoEntries.length ? formatRange(photoEntries, lang) : '';
  // Mode familial : on n'affiche pas le nombre total de photos (juste la période).
  const subtitle = range;
  // Photo de couverture : celle choisie par l'utilisateur (étoile),
  // sinon la première photo lisible du dossier.
  const coverItem =
    items.find((it) => it.photo.id === coverPhotoId && it.src) ??
    items.find((it) => it.src);
  const coverSrc = coverItem?.src ?? '';
  const coverStyle = effectiveCover(options.cover, photoEntries.length);

  // Couverture classique : la photo de couverture ne réapparaît dans les pages
  // que si elle porte un commentaire. Les montages (pêle-mêle, grille) sont un
  // avant-goût de l'album : leurs photos restent toutes dans les pages.
  const coverPhoto = coverItem?.photo;
  const pageSource =
    coverStyle === 'classic' && coverPhoto && coverPhoto.comment.trim().length === 0
      ? photos.filter((p) => p.id !== coverPhoto.id)
      : photos;

  const spec = TYPE_SPECS[options.typeface];
  const format = effectiveFormat(options);
  const pageH = pageHeight(format);
  const coverTitle = escapeHtml(spec.uppercaseTitle ? title.toUpperCase() : title);
  const srcOf = (p: Photo) => items.find((it) => it.photo.id === p.id)?.src ?? '';
  const imgTag = (src: string) => (src ? `<img src="${src}" />` : '');
  // Nombres seuls dans les attributs `style` (calculés, jamais saisis).
  const px = (n: number) => `${Math.round(n * 10) / 10}px`;

  // Titre de couverture : corps et hauteur estimés (`coverTitleLayout`, commun
  // aux deux moteurs) — les photos se rangent sous le titre, quelle que soit
  // sa longueur et ses retours à la ligne. Pas d'année sous le titre : qui la
  // veut l'écrit dans le titre (« Madère, octobre 2026 »).
  let coverHtml: string;
  if (coverStyle === 'scatter') {
    const picks = coverPicks(photoEntries, 'scatter', coverPhotoId, scatterIds);
    const head = coverTitleLayout(
      title,
      options.typeface,
      SCATTER_TITLE.size,
      COVER_W - 2 * SCATTER_TITLE.side,
    );
    const slots = scatterSlots(
      picks.length,
      seedOf(picks.map((p) => p.id)),
      pageH,
      // Page carrée : un peu plus d'air entre le titre et les premières photos.
      SCATTER_TITLE.top + head.height + (isSquare(format) ? 24 : 14),
    );
    const polas = picks
      .map((p, i) => {
        const s = slots[i];
        const box = polaroidBox(s.size);
        return `<figure class="pola" style="left:${px(s.cx - box.w / 2)};top:${px(s.cy - box.h / 2)};width:${px(box.w)};height:${px(box.h)};transform:rotate(${s.rot.toFixed(2)}deg);z-index:${s.z}">${imgTag(srcOf(p))}</figure>`;
      })
      .join('');
    coverHtml = `
        <section class="sheet cover-abs">
          <div class="cv-head">
            <h1 class="cover-title" style="font-size:${px(head.size)}">${coverTitle}</h1>
          </div>
          ${polas}
        </section>`;
  } else if (coverStyle === 'filmstrip') {
    const picks = coverPicks(photoEntries, 'filmstrip', coverPhotoId);
    const head = coverTitleLayout(
      title,
      options.typeface,
      GRID.titleSize,
      COVER_W - 2 * SCATTER_TITLE.side,
    );
    const layout = gridLayout(picks.length, pageH, head.height + 12);
    const cells = picks
      .map((p, i) => {
        const c = layout.cells[i];
        return `<div class="cell" style="left:${px(c.x)};top:${px(c.y)};width:${px(c.w)};height:${px(c.h)}">${imgTag(srcOf(p))}</div>`;
      })
      .join('');
    coverHtml = `
        <section class="sheet cover-abs">
          ${cells}
          <div class="cv-head grid-head" style="top:${px(layout.titleY)}">
            <h1 class="cover-title" style="font-size:${px(head.size)}">${coverTitle}</h1>
          </div>
        </section>`;
  } else {
    // Couverture classique : titre réduit au-delà de deux lignes ; la photo
    // cède le reste de la place en CSS (cf. `.cover`).
    const head = coverTitleLayout(title, options.typeface, 58, COVER_W - 92);
    coverHtml = `
        <section class="sheet cover">
          <span class="crop tl"></span><span class="crop tr"></span>
          <span class="crop bl"></span><span class="crop br"></span>
          <h1 class="cover-title" style="font-size:${px(head.size)}">${coverTitle}</h1>
          <div class="cover-hero">${imgTag(coverSrc)}</div>
          <div class="cover-foot">
            <span>${escapeHtml(subtitle)}</span>
            <span class="reg"></span>
          </div>
        </section>`;
  }

  // Carte des lieux juste après la couverture (rien si aucune photo n'a de GPS).
  // Avec les cartes de photos, la page ne reprend que les lieux qui en ont une :
  // décocher une photo prise ailleurs l'en retire aussi.
  const mapModel = options.showMap
    ? buildMapModel(
        mapIds.size ? photosOfMappedPlaces(photos, mapIds) : photos,
        options.typeface,
        options.background,
        lang,
        pageH,
      )
    : null;
  const mapHtml = mapModel ? mapPageHtml(mapModel, pageH) : '';

  const ctx: PageCtx = {
    dateFormat: options.dateFormat,
    showPlace: options.showPlace,
    frame: options.frame,
    lang,
    interactive,
    options,
  };
  const pages = paginateEntries(pageSource, options.photoSize, {
    wide: mapIds,
    commentScale: COMMENT_SCALE[options.commentSize],
    perPhotoSize: true,
    narrow: isSquare(format),
  })
    .map((page, index) => {
      const no = index + 1;
      if (page.type === 'text') return textPageHtml(page.item, no, ctx);
      const groupItems = page.items.map(
        (p) => items.find((it) => it.photo.id === p.id)!,
      );
      if (page.size === 'full') return fullPageHtml(groupItems[0], ctx);
      return pageHtml(groupItems, page.size, page.solo, no, ctx);
    })
    .join('');

  return `<!DOCTYPE html>
    <html lang="${lang}">
      <head>
        <meta charset="utf-8" />
        ${CSP_META}
        <!-- width = largeur de page A4 en points : l'aperçu WebView met la page
             à l'échelle de l'écran ; ignoré par expo-print (dimensions fournies).
             En aperçu, la largeur ajoute les marges du plan de travail.
             PDF d'un format réduit (16 × 21, 16 × 16) : largeur de la page
             réelle. Sans effet sur l'échelle du PDF sous iOS, qui compose la
             page sur 1,25 fois sa largeur quoi qu'il arrive (cf. printZoom). -->
        <meta name="viewport" content="width=${interactive ? PAGE_WIDTH + 2 * DESK_GAP : Math.round(PAGE_FORMATS[format].print.width * 100) / 100}, initial-scale=1" />
        <style>${buildStyles(options)}${interactive ? deskCss(pageH) : printScale(format)}</style>
      </head>
      <body class="${[interactive ? 'desk' : '', isSquare(format) ? 'fmt-square' : ''].filter(Boolean).join(' ')}">
        ${coverHtml}
        ${mapHtml}
        ${pages}
        <section class="sheet end">
          <p class="orn">✦</p>
          <!-- coverTitle : déjà passé par escapeHtml (cf. sa déclaration). -->
          <h2>${coverTitle}</h2>
          <p>${escapeHtml(subtitle)}</p>

          <p class="credit">${creditHtml()}</p>
        </section>
      </body>
    </html>`;
}

/**
 * Mise à l'échelle du PDF : la page mise en page sur 595 unités de large sort à
 * sa largeur réelle (16 cm = 453,5 pt ; A4 = 595 pt). **Tous** les formats en
 * ont besoin, sous iOS comme sous Android, A4 et rapport pro compris
 * (`printZoom`). Jamais dans l'aperçu, qui montre les pages à l'échelle de
 * l'écran.
 */
function printScale(format: PageFormat): string {
  const { print } = PAGE_FORMATS[format];
  const ios = Platform.OS === 'ios';
  // iOS compose la page sur 1,25 fois sa largeur avant de la réduire : le zoom
  // en tient compte (`printZoom`), sinon l'album sortait à 80 %, calé en haut
  // à gauche. `min-width` : si la page était composée plus étroite que prévu,
  // le contenu déborderait et iOS le réduirait à la largeur — jamais de
  // contenu coupé à droite.
  return `
  @page { size: ${print.width.toFixed(2)}pt ${print.height.toFixed(2)}pt; margin: 0; }
  html { zoom: ${printZoom(format, ios).toFixed(5)}; }
  body { min-width: ${PAGE_WIDTH}px; }`;
}

/**
 * Mention de l'app suivie du monogramme « CC » (SVG en ligne, à la hauteur de
 * `LOGO_MARK_SCALE` fois le corps du texte, centré sur sa ligne).
 */
function creditHtml(): string {
  const logo = LOGO_MARK_SVG.replace('<svg ', '<svg class="credit-logo" aria-hidden="true" ');
  return `${escapeHtml(ALBUM_CREDIT)}${logo}`;
}

const CREDIT_LOGO_CSS = `
  .credit { display: flex; align-items: center; justify-content: center; gap: 0.35em; }
  .credit-logo { width: ${LOGO_MARK_SCALE}em; height: ${LOGO_MARK_SCALE}em; flex: 0 0 auto; }`;

/** Compteur des découpes SVG : plusieurs cartes cohabitent dans le même document. */
let svgClipSeq = 0;

/**
 * Éléments d'un modèle de carte (`albumMap.ts`) en SVG : `defs` (découpes) et
 * corps. Simple transcription — tout le placement est calculé dans le modèle,
 * à l'identique pour le rendu Skia (`drawMapItems`).
 */
function mapSvgParts(items: MapItem[]): { defs: string; body: string } {
  const clips = new Map<string, string>();
  const clipId = (r: MapRect) => {
    const key = `${r.x},${r.y},${r.w},${r.h}`;
    let id = clips.get(key);
    if (!id) {
      id = `mc${svgClipSeq++}`;
      clips.set(key, id);
    }
    return id;
  };
  const body = items
    .map((it) => {
      if (it.kind === 'shape') {
        const attrs = [
          `d="${it.d}"`,
          `fill="${it.fill ?? 'none'}"`,
          it.stroke ? `stroke="${it.stroke}" stroke-width="${it.width ?? 1}"` : '',
          it.dash ? `stroke-dasharray="${it.dash.join(' ')}"` : '',
          it.opacity !== undefined ? `opacity="${it.opacity}"` : '',
          it.offset ? `transform="translate(${it.offset.join(' ')})"` : '',
        ].join(' ');
        const path = `<path ${attrs}/>`;
        // Découpe posée sur un groupe : elle ne subit pas le décalage du tracé.
        return it.clip ? `<g clip-path="url(#${clipId(it.clip)})">${path}</g>` : path;
      }
      const face = FACES[it.fam];
      const weight = it.bold ? face.bold[0] : face.regular[0];
      const spacing = it.spacing ? ` letter-spacing="${it.spacing}"` : '';
      const halo = it.halo
        ? ` stroke="${it.halo}" stroke-width="2.2" stroke-linejoin="round" paint-order="stroke"`
        : '';
      return `<text x="${it.x}" y="${it.y}" text-anchor="${it.anchor}" font-size="${it.size}" font-weight="${weight}" fill="${it.color}"${halo}${spacing} style="font-family:${FAM_CSS[it.fam]}">${escapeHtml(it.text.replace(/\s+/g, ' '))}</text>`;
    })
    .join('');
  const defs = [...clips]
    .map(([key, id]) => {
      const [x, y, w, h] = key.split(',');
      return `<clipPath id="${id}"><rect x="${x}" y="${y}" width="${w}" height="${h}"/></clipPath>`;
    })
    .join('');
  return { defs, body };
}

/** Page « Nos lieux de visite » : un SVG pleine page. */
function mapPageHtml(model: MapModel, pageH: number): string {
  const { defs, body } = mapSvgParts(model.items);
  return `
        <section class="sheet mappage">
          <svg width="${PAGE_WIDTH}" height="${pageH}" viewBox="0 0 ${PAGE_WIDTH} ${pageH}" xmlns="http://www.w3.org/2000/svg"><defs>${defs}</defs>${body}</svg>
        </section>`;
}

/** Repère de la carte d'une photo : pointe au centre de la carte (cf. `.mpin`). */
const MINI_PIN_SVG = (() => {
  const { body } = mapSvgParts(miniPinItems(0, 0));
  return `<svg class="mpin" viewBox="-12 -30 24 32" width="24" height="32" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
})();

/** Carte d'une photo, à poser dans une case de `w × h` points. */
interface MiniMap {
  /** Vraie image (Apple Plans), recadrée ; sinon dessin composé pour la case. */
  image: boolean;
  html: (w: number, h: number) => string;
}

/**
 * Contenu de la carte d'une photo : l'image Apple Plans (base64) ou, à défaut,
 * la carte dessinée hors ligne — et le repère au centre.
 */
function miniMapHtml(
  photo: Photo,
  b64: string | null,
  typeface: ExportOptions['typeface'],
  lang: Lang,
): MiniMap | undefined {
  if (!photoCoords(photo)) return undefined;
  if (b64) {
    return {
      image: true,
      html: () => `<img class="mapimg" src="data:image/jpeg;base64,${b64}" />${MINI_PIN_SVG}`,
    };
  }
  return {
    image: false,
    html: (w, h) => {
      const { defs, body } = mapSvgParts(buildMiniMapModel(photo, typeface, lang, w, h).items);
      return `<svg class="mm" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg"><defs>${defs}</defs>${body}</svg>${MINI_PIN_SVG}`;
    },
  };
}

/** Une ligne factuelle « Clé : valeur » du rapport professionnel. */
function proMeta(label: string, value: string, cls = '', rich = false): string {
  const body = rich ? richToHtml(value, escapeHtml) : escapeHtml(value);
  return `<div class="row ${cls}"><dt>${label}</dt><dd>${body}</dd></div>`;
}

/** Hauteur de la photo de la page de garde du rapport (points A4). */
const PRO_COVER_PHOTO_H = 320;

/** Corps du texte d'un rapport pro, rapporté au corps normal (`proTextSize`). */
function proScale(options: ExportOptions): number {
  return PRO_TEXT_SCALE[options.proTextSize ?? 'normal'];
}

/**
 * Lignes de la table récapitulative du rapport pro : n°, date et heure, lieu,
 * page — communes au PDF et aux images.
 */
export function proSummaryRows(pages: AlbumPage[], showPlace: boolean, lang: Lang): string[][] {
  const rows: string[][] = [];
  pages.forEach((page, i) => {
    if (page.type === 'text') return;
    for (const p of page.items) {
      rows.push([
        String(rows.length + 1),
        summaryDate(photoDate(p), lang),
        (showPlace ? properPlace(p.place ?? '', lang) : '') || '—',
        String(i + 1),
      ]);
    }
  });
  return rows;
}

/** En-tête courant d'une page du rapport pro : titre et référence, nature et date. */
export function proHeadTexts(
  title: string,
  options: ExportOptions,
  lang: Lang,
): { left: string; right: string; today: string } {
  const D = dict(lang).doc;
  const today = new Date().toLocaleDateString(localeTag(lang), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  return {
    left: [title.replace(/\s*\n\s*/g, ' '), (options.proReference ?? '').trim()]
      .filter(Boolean)
      .join(' · '),
    right: `${D.reportShort} · ${D.establishedOn.toLowerCase()} ${today}`,
    today,
  };
}

/** Largeur utile d'une fiche pro pleine largeur (595 moins les marges de 56). */
const PRO_COL_W = PAGE_FORMATS.a4.print.width - 112;

/** Lignes fixes d'une fiche pro (lieu, date) selon les réglages. */
function proRows(options: ExportOptions): number {
  return (options.showPlace ? 1 : 0) + (options.dateFormat === 'none' ? 0 : 1);
}

function proEntryHtml(
  item: Item,
  number: number,
  dateFormat: ExportOptions['dateFormat'],
  showPlace: boolean,
  lang: Lang,
  interactive = false,
  /** Taille de la fiche (celle de sa page). */
  size: ProPhotoSize = 'medium',
  /** Hauteur de vignette propre à la fiche (grande : remplit la page). */
  frameH?: number,
  /** Coordonnées GPS à la suite du lieu. */
  coords = false,
): string {
  const { photo, src } = item;
  const D = dict(lang).doc;
  // « Aucune » retire la ligne de date entière, pas seulement sa valeur.
  const date =
    dateFormat === 'none'
      ? ''
      : formatPhotoDate(photoDate(photo), dateFormat, lang) || '—';
  // Comme la date, « Lieu » disparaît en entier quand l'option est décochée.
  // Une ligne sans valeur n'est pas posée : « Lieu — » et « Description — »
  // n'apprenaient rien et alourdissaient la fiche (retour testeur).
  const gps = showPlace && coords && photo.coords ? formatCoords(photo.coords, lang) : '';
  const place = showPlace
    ? [properPlace(photo.place ?? '', lang), gps].filter(Boolean).join(' · ')
    : '';
  const desc = photo.comment.trim();
  const img = src
    ? `<img src="${src}" />`
    : `<span class="missing">${D.imageUnavailable}</span>`;
  const body = `
      <div class="num">${D.photoNo(number)}</div>
      <div class="frame"${frameH ? ` style="height: ${frameH}px;"` : ''}>${img}</div>
      <dl class="meta">
        ${place ? proMeta(D.place, place) : ''}
        ${date ? proMeta(D.date, date, 'date') : ''}
        ${desc ? proMeta(D.description, desc, '', true) : ''}
      </dl>`;
  return `
    <article class="entry sz-${size}" id="e-${escapeHtml(photo.id)}">
      ${interactive ? `<a class="edit" href="${editHref(photo.id)}">${body}</a>` : body}
    </article>`;
}

/**
 * Page de texte seule du rapport : sa propre page, texte en haut par défaut
 * (présentation « document »), au milieu ou en bas selon `textVAlign`.
 */
function proTextPageHtml(
  item: Photo,
  pageLabel: string,
  interactive: boolean,
  last: string,
  head = '',
): string {
  const text = escapeHtml(item.comment.trim()).replace(/\n/g, '<br/>');
  const body = `<div class="pro-text-body">${text}</div>`;
  return `
    <section class="sheet pro-text tv-${item.textVAlign ?? 'top'}" id="e-${escapeHtml(item.id)}">
      ${head}
      ${interactive ? `<a class="edit" href="${editHref(item.id)}">${body}</a>` : body}
      ${last}
      <p class="footer">${pageLabel}</p>
    </section>`;
}

/**
 * Rapport photographique sobre (fond blanc, factuel), en **pages explicites**
 * (`paginateProEntries`) : les mêmes que les images du rapport. Chaque page ne
 * reçoit que les fiches qui y tiennent (hauteur estimée) ; si une estimation
 * se trompe, la feuille s'allonge (`min-height`) plutôt que de tronquer une
 * description — essentiel pour une expertise. En aperçu, les pages sont posées
 * en feuilles sur un plan de travail, comme l'album Loisir.
 */
function buildProDocument(
  items: Item[],
  title: string,
  options: ExportOptions,
  lang: Lang,
  /** Aperçu : fiches et pages de texte cliquables (taille, position du texte). */
  interactive = false,
  /** Photo de la page de garde : celle marquée d'une étoile ★ (sinon la 1ʳᵉ). */
  coverPhotoId?: string,
): string {
  const { textAlign, dateAlign, showPlace } = options;
  // « Détaillée » porte l'heure dans le rapport (cf. `reportDateFormat`).
  const dateFormat = reportDateFormat(options.dateFormat);
  // Page de garde : la photo étoilée, sinon la première photo lisible.
  const coverItem = options.proCoverPhoto
    ? (items.find((it) => it.photo.id === coverPhotoId && it.src) ??
      items.find((it) => it.photo.kind !== 'text' && it.src))
    : undefined;
  const photoTotal = items.filter((it) => it.photo.kind !== 'text').length;
  const scale = proScale(options);
  const pages = paginateProEntries(
    items.map((it) => it.photo),
    scale,
    proRows(options),
    options.proPhotoSize,
    options.proCoords,
    options.proTextBold,
  );
  const byId = new Map(items.map((it) => [it.photo.id, it]));
  const credit = `<p class="credit">${creditHtml()}</p>`;
  const D = dict(lang).doc;
  // En-tête courant : une page sortie du rapport reste identifiable (titre,
  // référence du dossier, date d'établissement).
  const reference = options.proReference.trim();
  const author = options.proAuthor.trim();
  const headTexts = proHeadTexts(title, options, lang);
  const today = headTexts.today;
  const head = `<p class="head"><span>${escapeHtml(headTexts.left)}</span><span>${escapeHtml(headTexts.right)}</span></p>`;
  const rows = proRows(options);
  // Grande fiche : la vignette remplit la page, sans dépasser ce que la photo
  // occupe à pleine largeur (pas de vide au-dessus d'un paysage).
  const largeFrameH = (p: Photo): number => {
    const maxH = proLargeFrameH(p, scale, rows, options.proCoords, options.proTextBold);
    const aspect = byId.get(p.id)?.aspect;
    return aspect ? Math.min(maxH, Math.ceil(PRO_COL_W / aspect)) : maxH;
  };
  // Les photos sont numérotées dans l'ordre ; la mention de l'app se pose en
  // pied de la dernière page.
  let photoNo = 0;
  const summaryLast = options.proSummary && options.proSummaryEnd;
  const sheets = pages
    .map((page, i) => {
      // Compteur « page 2/4 » en bas à droite (la page de garde n'est pas comptée).
      const no = escapeHtml(dict(lang).doc.pageOf(i + 1, pages.length));
      // Mention de l'app sur la vraie dernière page : la table, si elle clôt le rapport.
      const last = i === pages.length - 1 && !summaryLast ? credit : '';
      if (page.type === 'text') return proTextPageHtml(page.item, no, interactive, last, head);
      const entries = page.items
        .map((p) =>
          proEntryHtml(
            byId.get(p.id)!,
            ++photoNo,
            dateFormat,
            showPlace,
            lang,
            interactive,
            page.size as ProPhotoSize,
            page.size === 'large' ? largeFrameH(p) : undefined,
            options.proCoords,
          ),
        )
        .join('');
      return `
    <section class="sheet pro-page sz-${page.size}">
      ${head}
      ${entries}
      ${last}
      <p class="footer">${no}</p>
    </section>`;
    })
    .join('');

  // Table récapitulative (après la page de garde, ou en fin de rapport selon
  // `proSummaryEnd`) : n°, date, lieu et page de
  // chaque photo, `PRO_SUMMARY.perPage` lignes par page.
  const S = PRO_SUMMARY;
  const summaryRows = proSummaryRows(pages, showPlace, lang).map(
    (cells) => `<tr>${cells.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`,
  );

  let summary = '';
  if (options.proSummary) {
    for (let i = 0; i < summaryRows.length; i += S.perPage) {
      summary += `
    <section class="sheet pro-summary">
      ${head}
      <h2>${escapeHtml(D.summaryTitle)}</h2>
      <table class="sum">
        <thead><tr><th>${escapeHtml(D.summaryNo)}</th><th>${escapeHtml(D.date)}</th><th>${escapeHtml(D.place)}</th><th>${escapeHtml(D.summaryPage)}</th></tr></thead>
        <tbody>${summaryRows.slice(i, i + S.perPage).join('')}</tbody>
      </table>
      ${summaryLast && i + S.perPage >= summaryRows.length ? credit : ''}
    </section>`;
    }
  }
  const photoEntries = items.filter((it) => it.photo.kind !== 'text').map((it) => it.photo);
  const period = photoEntries.length ? formatRange(photoEntries, lang) : '';

  // Encadrement des photos : seule la caisse change, la hauteur de la vignette
  // ne dépend que de la taille (et du corps du texte). Jamais d'aplat derrière
  // la photo : un portrait y sortait flanqué de deux bandes grises.
  const frameCss = {
    card: 'background: transparent; border: 0; border-radius: 6px;',
    border: 'background: transparent; border: 1px solid #d7dbe0; border-radius: 4px;',
    polaroid:
      'background: #ffffff; border: 1px solid #e5e7eb; border-radius: 2px; padding: 14px 14px 20px;',
    none: 'background: transparent; border: 0; border-radius: 0;',
  }[options.frame];
  const L = PRO_LAYOUT;
  const px = (n: number) => `${Math.round(n * 10) / 10}px`;
  // Intitulés gris : ils grandissent moitié moins que les valeurs.
  const labelScale = 1 + (scale - 1) / 2;

  const styles = `
    ${MONTSERRAT_FACE}
    /* Pas d'agrandissement automatique des petits textes par iOS : sans cela,
       Normale et Grande s'affichaient pareil dans l'aperçu. */
    html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact; }
    body { margin: 0; background: #ffffff; color: #14181f;
      font-family: 'Montserrat', Georgia, serif; font-size: 12px; }
    @page { size: ${PAGE_WIDTH}pt ${L.pageH}pt; margin: 0; }
    /* Feuille A4 : hauteur minimale d'une page, saut après chacune. */
    .sheet { position: relative; min-height: ${L.pageH}px; background: #ffffff;
      page-break-after: always; }
    .sheet:last-of-type { page-break-after: auto; }
    /* Page de garde : composition centrée (sur-titre, titre, filet, photo de
       couverture, mentions). Feuille à hauteur de page : le flex y est sûr. */
    .cover {
      height: ${L.pageH}px; padding: 64px 56px ${L.padBottom}px;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      text-align: center;
    }
    .cover .kicker { margin: 0; font-size: 11px; letter-spacing: 5px; color: #6b7280; font-weight: 700; }
    .cover h1 { font-size: 34px; line-height: 1.2; font-weight: 700; margin: 14px 0 18px; color: #111827; }
    .cover .rule { height: 2px; background: #111827; width: 64px; margin: 0 0 28px; }
    /* Cadre blanc et ombre visibles en entier : pas de rognage (overflow
       visible), la photo cadre comprise tient dans la hauteur réservée. */
    .cover-photo {
      width: 100%; height: ${PRO_COVER_PHOTO_H}px; margin: 0 0 28px;
      display: flex; align-items: center; justify-content: center;
    }
    .cover-photo img {
      box-sizing: border-box; max-width: 100%; max-height: 100%;
      object-fit: contain; display: block;
      border: 8px solid #ffffff; box-shadow: 0 2px 10px rgba(17,24,39,0.18);
    }
    .cover .facts { margin: 0; font-size: 13px; color: #14181f; line-height: 1.7; }
    .cover .facts span { color: #6b7280; }
    /* En-tête courant des pages : titre et référence, nature et date du rapport. */
    .head { position: absolute; left: 56px; right: 56px; top: 14px; margin: 0;
      display: flex; justify-content: space-between; gap: 16px;
      padding-bottom: 5px; border-bottom: 1px solid #e5e7eb;
      font-size: 8.5px; letter-spacing: 0.6px; color: #6b7280; text-align: left; }
    .head span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .head span:last-child { flex: none; }
    /* Table récapitulative. */
    .pro-summary { height: ${L.pageH}px; padding: ${S.top}px 56px ${L.padBottom}px; }
    .pro-summary h2 { margin: 0 0 ${S.titleGap}px; font-size: ${S.titleSize}px; font-weight: 700;
      color: #111827; line-height: 1.2; }
    .sum { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: ${S.size}px; }
    .sum th { text-align: left; font-size: ${S.headSize}px; letter-spacing: 1px; font-weight: 500;
      text-transform: uppercase; color: #6b7280; height: ${S.rowH}px; padding: 0 6px 0 0;
      border-bottom: 1px solid #111827; }
    .sum td { height: ${S.rowH}px; padding: 0 6px 0 0; border-bottom: 1px solid #f1f2f4;
      color: #14181f; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    ${S.cols.map((c, i) => `.sum th:nth-child(${i + 1}) { width: ${c * 100}%; }`).join(' ')}
    .sum th:last-child, .sum td:last-child { text-align: right; padding-right: 0; }
    /* Page de fiches : depuis le haut. Les petites se posent deux par ligne
       (inline-block) ; lignes centrées, pour qu'une petite seule ne reste pas
       calée à gauche. */
    .pro-page { padding: ${L.padTop}px 46px ${L.padBottom}px; font-size: 0; text-align: center; }
    .entry { margin: 0 10px ${L.entryGap}px; font-size: ${px(12 * scale)}; text-align: left; }
    .entry.sz-small { display: inline-block; vertical-align: top; width: calc(50% - 20.5px); }
    a.edit { display: block; color: inherit; text-decoration: none; }
    .num { font-size: ${px(13 * scale)}; font-weight: 700; color: #111827; margin-bottom: 8px;
      letter-spacing: 0.5px; }
    .frame { overflow: hidden;
      display: flex; align-items: center; justify-content: center; ${frameCss} }
    .sz-small .frame { height: ${proFrameH('small', scale)}px; }
    .sz-medium .frame { height: ${proFrameH('medium', scale)}px; }
    .sz-large .frame { height: ${proFrameH('large', scale)}px; }
    .frame img { max-width: 100%; max-height: 100%; object-fit: contain; display: block;
      border-radius: ${options.frame === 'card' ? 6 : 0}px; }
    .missing { color: #9ca3af; font-style: italic; }
    .meta { margin: ${L.metaTop}px 0 0; }
    .meta .row { display: flex; gap: 12px; padding: 5px 0; border-bottom: 1px solid #f1f2f4; }
    .meta dt { width: ${px(96 * labelScale)}; flex-shrink: 0; color: #6b7280; margin: 0;
      text-transform: uppercase; font-size: ${px(10 * labelScale)}; letter-spacing: 1px;
      padding-top: 2px; }
    .sz-small .meta dt { width: ${px(PRO_SMALL_DT * labelScale)}; }
    .meta dd { margin: 0; color: #14181f; line-height: 1.5;
      font-weight: ${options.proTextBold ? 800 : 500}; }
    /* La valeur de date occupe toute la largeur restante pour que son
       alignement (gauche / centre / droite) soit visible. */
    .meta .row.date dd { flex: 1; text-align: ${dateAlign}; }
    /* Page de texte : position verticale choisie dans l'aperçu (haut par défaut). */
    .pro-text { padding: 64px 56px ${L.padBottom}px; display: flex; flex-direction: column; }
    .pro-text.tv-top { justify-content: flex-start; }
    .pro-text.tv-middle { justify-content: center; }
    .pro-text.tv-bottom { justify-content: flex-end; }
    .pro-text-body { text-align: ${textAlign}; white-space: pre-wrap;
      font-size: ${px(20 * scale)}; line-height: 1.7; color: #14181f;
      font-weight: ${options.proTextBold ? 800 : 500}; }
    /* Compteur de pages « page 2/4 », en bas à droite (marge des fiches). */
    .footer { position: absolute; left: 46px; right: 46px; bottom: 22px; margin: 0;
      text-align: right; font-size: 10px; letter-spacing: 1px; color: #6b7280; }
    /* Mention de l'app en pied de la dernière page, au-dessus du numéro. */
    .credit { position: absolute; left: 0; right: 0; bottom: 44px; margin: 0;
      font-size: 12px; letter-spacing: 0.6px; color: #6b7280; }
    ${CREDIT_LOGO_CSS}
    ${
      interactive
        ? `
    body.desk { background: #cdc7bc; padding: ${DESK_GAP}px ${DESK_GAP}px 2px; }
    body.desk .sheet { width: ${PAGE_WIDTH}px; margin: 0 0 ${DESK_GAP + 4}px;
      box-shadow: 0 0 0 1px rgba(31,29,26,0.12), 0 3px 12px rgba(31,29,26,0.28); }`
        : ''
    }`;
  const colon = lang === 'fr' ? ' :' : ':';

  const facts = [
    `${escapeHtml(D.establishedOn)} ${escapeHtml(today)}`,
    // Deux-points : précédés d'une espace en français, collés en anglais.
    author ? `<span>${escapeHtml(D.author)}${colon}</span> ${escapeHtml(author)}` : '',
    reference ? `<span>${escapeHtml(D.reference)}${colon}</span> ${escapeHtml(reference)}` : '',
    period ? `<span>${escapeHtml(D.period)}${colon}</span> ${escapeHtml(period)}` : '',
    `<span>${escapeHtml(D.photoCountLabel)}${colon} ${photoTotal}</span>`,
  ]
    .filter(Boolean)
    .join('<br/>');
  return `<!DOCTYPE html>
    <html lang="${lang}">
      <head>
        <meta charset="utf-8" />
        ${CSP_META}
        <meta name="viewport" content="width=${interactive ? PAGE_WIDTH + 2 * DESK_GAP : PAGE_WIDTH}, initial-scale=1" />
        <style>${styles}${interactive ? '' : printScale('a4')}</style>
      </head>
      <body${interactive ? ' class="desk"' : ''}>
        <section class="sheet cover">
          <p class="kicker">${escapeHtml(D.reportKicker)}</p>
          <h1>${escapeHtml(title)}</h1>
          <div class="rule"></div>
          ${coverItem ? `<div class="cover-photo"><img src="${coverItem.src}" /></div>` : ''}
          <p class="facts">${facts}</p>
        </section>
        ${options.proSummaryEnd ? '' : summary}
        ${sheets}
        ${options.proSummaryEnd ? summary : ''}


      </body>
    </html>`;
}

/** Base de nom de fichier « Titre JJ-MM-AAAA » (sans caractères interdits). */
export function albumFileBase(title: string): string {
  const safe = title.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
  return `${safe || 'Album'} ${fileDateStamp()}`;
}

/**
 * Rend le HTML en PDF puis copie le fichier vers un nom lisible
 * (« Nom de l'album JJ-MM-AAAA.pdf ») pour qu'il soit identifiable au partage.
 * @returns l'URI du PDF nommé.
 */
export async function htmlToPdfFile(
  html: string,
  title: string,
  /** Format des pages (A4 par défaut ; cf. `effectiveFormat`). */
  format: PageFormat = 'a4',
): Promise<string> {
  const { uri } = await Print.printToFileAsync({
    html,
    ...PAGE_FORMATS[format].print,
  });
  const dest = `${FileSystem.cacheDirectory}${albumFileBase(title)}.pdf`;
  try {
    await FileSystem.deleteAsync(dest, { idempotent: true });
    await FileSystem.copyAsync({ from: uri, to: dest });
    const info = await FileSystem.getInfoAsync(dest);
    if (info.exists && typeof info.size === 'number') {
      const mo = info.size / (1024 * 1024);
      if (mo > 10) {
        console.warn(`[pdf] PDF volumineux : ${mo.toFixed(1)} Mo (> 10 Mo)`);
      }
    }
    return dest;
  } catch {
    // En cas d'échec de renommage, on partage au moins le PDF d'origine.
    return uri;
  }
}

/** Ouvre la feuille de partage iOS pour un fichier généré. */
export async function shareFile(
  uri: string,
  title: string,
  mimeType: string,
  UTI: string,
): Promise<void> {
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(uri, {
      mimeType,
      dialogTitle: `Envoyer « ${title} »`,
      UTI,
    });
  }
}
