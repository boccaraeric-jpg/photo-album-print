"""Génère src/mapDetailData.ts : routes, frontières, lacs, rivières et villes de la
carte posée à côté d'une photo quand Apple Plans n'est pas là (Android, hors ligne).

Sources, à télécharger dans un même dossier :
- Natural Earth 1:10m (domaine public), fichiers GeoJSON de
  https://github.com/nvkelso/natural-earth-vector/tree/master/geojson :
  ne_10m_admin_0_boundary_lines_land, ne_10m_lakes, ne_10m_lakes_europe,
  ne_10m_rivers_lake_centerlines, ne_10m_rivers_europe, ne_10m_roads
- GeoNames `cities5000.txt` (licence CC BY 4.0, attribution « © GeoNames » sur la
  carte) : https://download.geonames.org/export/dump/cities5000.zip

    python design/build-mapdata.py <dossier>

Codage des lignes : le même que `build-worldmap.py` (différences en entiers
variables), à 1/Q degré. Décodage : `src/mapDetail.ts`.
"""
import importlib.util
import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('worldmap', os.path.join(HERE, 'build-worldmap.py'))
worldmap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worldmap)

Q = 250  # 1/250 de degré ≈ 450 m : moins d'un point sur la carte imprimée
TOL = 0.004


def features(src, name):
    with open(os.path.join(src, f'{name}.geojson'), encoding='utf8') as f:
        return json.load(f)['features']


def parts(geom):
    """Lignes d'une géométrie (contour extérieur seul pour les polygones)."""
    if not geom:
        return []
    c = geom['coordinates']
    return {
        'LineString': lambda: [c],
        'MultiLineString': lambda: c,
        'Polygon': lambda: [c[0]],
        'MultiPolygon': lambda: [p[0] for p in c],
    }[geom['type']]()


def encode(lines, min_points):
    out = []
    for line in lines:
        pts = [(p[0], p[1]) for p in line]
        closed = min_points > 2
        pts = worldmap.douglas_peucker(pts, TOL)
        if closed and pts and pts[0] == pts[-1]:
            pts = pts[:-1]
        q = []
        for lon, lat in pts:
            p = (round((lon + 180) * Q), round((lat + 90) * Q))
            if not q or p != q[-1]:
                q.append(p)
        if len(q) < min_points:
            continue
        s = worldmap.varint(len(q))
        px = py = 0
        for x, y in q:
            s += worldmap.varint(x - px) + worldmap.varint(y - py)
            px, py = x, y
        out.append(s)
    return ''.join(out)


def roads(src):
    major, minor = [], []
    for f in features(src, 'ne_10m_roads'):
        kind = f['properties'].get('type')
        if kind in ('Major Highway', 'Beltway', 'Bypass'):
            major += parts(f['geometry'])
        elif kind == 'Secondary Highway':
            minor += parts(f['geometry'])
    return major, minor


def places(src):
    rows = []
    with open(os.path.join(src, 'cities5000.txt'), encoding='utf8') as f:
        for line in f:
            c = line.rstrip('\n').split('\t')
            # PPLX = quartier d'une ville : ferait doublon avec elle.
            if c[7] == 'PPLX':
                continue
            pop = int(c[14] or 0)
            if pop < 5000:
                continue
            rows.append((c[1], float(c[4]), float(c[5]), pop, c[7]))

    # GeoNames répète parfois la population d'une commune sur un de ses hameaux
    # (« Valfin-lès-Saint-Claude »), qui masquait alors la ville elle-même.
    # Sièges rangés par case de 0,2° : seuls les voisins sont comparés.
    seats = {}
    for r in rows:
        if r[4].startswith('PPLA'):
            seats.setdefault((int(r[1] * 5), int(r[2] * 5)), []).append(r)
    out = []
    for name, lat, lon, pop, code in rows:
        copy = code == 'PPL' and any(
            s[0] != name and s[0] in name and 0.8 < pop / s[3] < 1.3
            and abs(s[1] - lat) < 0.1 and abs(s[2] - lon) < 0.13
            for i in (-1, 0, 1) for j in (-1, 0, 1)
            for s in seats.get((int(lat * 5) + i, int(lon * 5) + j), ()))
        if copy:
            continue
        x = round((lon + 180) * 100)
        y = round((lat + 90) * 100)
        # Rang = log2 de la population ; une capitale passe devant.
        rank = round(math.log2(pop)) + (3 if code == 'PPLC' else 0)
        # Ni séparateur ni caractère de contrôle dans un nom.
        clean = ''.join(ch if ch.isprintable() and ch != '|' else ' ' for ch in name)
        out.append(f'{x}|{y}|{rank}|{clean}')
    return '\n'.join(out)


def main(src):
    major, minor = roads(src)
    layers = {
        'ROADS_MAJOR': encode(major, 2),
        'ROADS_MINOR': encode(minor, 2),
        'BORDERS': encode(
            [l for f in features(src, 'ne_10m_admin_0_boundary_lines_land') for l in parts(f['geometry'])], 2),
        'LAKES': encode(
            [l for n in ('ne_10m_lakes', 'ne_10m_lakes_europe') for f in features(src, n)
             for l in parts(f['geometry'])], 3),
        'RIVERS': encode(
            [l for n in ('ne_10m_rivers_lake_centerlines', 'ne_10m_rivers_europe') for f in features(src, n)
             if f['properties'].get('featurecla') != 'Lake Centerline' for l in parts(f['geometry'])], 2),
    }
    towns = places(src)
    out = os.path.join(HERE, '..', 'src', 'mapDetailData.ts')
    with open(out, 'w', encoding='utf8', newline='\n') as f:
        f.write(
            '// Détail des cartes hors ligne. Routes, frontières, lacs et rivières : Natural\n'
            '// Earth 1:10m (domaine public) ; villes : GeoNames (CC BY 4.0).\n'
            '// Généré par design/build-mapdata.py — ne pas éditer. Décodage : mapDetail.ts.\n'
            '/* eslint-disable */\n'
            f'export const DETAIL_Q = {Q};\n'
        )
        for name, body in layers.items():
            f.write(f"export const {name} = '{body}';\n")
            print(f'{name}: {len(body) / 1e6:.2f} Mo')
        # Noms issus d'une base publique : chaîne échappée, jamais un gabarit `…`
        # (un `${…}` dans un nom s'exécuterait dans l'app).
        f.write(f'export const PLACES = {json.dumps(towns, ensure_ascii=False)};\n')
        print(f'PLACES: {len(towns.encode()) / 1e6:.2f} Mo')


if __name__ == '__main__':
    main(sys.argv[1])
