#!/usr/bin/env python3
"""Build the compact data files used by the web page (docs/data/).

  tools/build_web_data.py

countries.json  country outlines from Natural Earth (public domain): 1:50m, with 1:10m for small territories
cities.json     cities of 15 000+ people from GeoNames (CC BY 4.0), used for naming and searching stops

Also copies example-trips.json into docs/ so the page can load it.
"""
import io, json, os, sys, zipfile
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from travelanim import CACHE, NE_URL, GEONAMES_URL, NAME_FIX, download

OUT = os.path.join(os.path.dirname(__file__), '..', 'docs', 'data')


def countries():
    feats = []; seen = set()
    for res, small, nd in (('10m', True, 4), ('50m', False, 3)):
        for ft in json.load(open(download(NE_URL % res, os.path.join(CACHE, 'ne%s.geojson' % res[:2]))))['features']:
            p = ft['properties']; g = ft['geometry']
            iso = (p.get('ISO_A2_EH') or '-99').lower()
            key = iso if iso != '-99' else 'x:' + p['NAME']
            if key in seen: continue
            polys = g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]
            xs = [c[0] for po in polys for c in po[0]]; ys = [c[1] for po in polys for c in po[0]]
            bb = [min(xs), min(ys), max(xs), max(ys)]
            if small and (iso == '-99' or (bb[2] - bb[0]) * (bb[3] - bb[1]) > 4): continue
            seen.add(key)
            out = []
            for po in polys:
                rings = []
                for r in po:
                    flat = []
                    for c in r:
                        x, y = round(c[0], nd), round(c[1], nd)
                        if len(flat) >= 2 and flat[-2] == x and flat[-1] == y: continue
                        flat += [x, y]
                    if len(flat) >= 8: rings.append(flat)
                if rings: out.append(rings)
            feats.append(dict(iso=None if iso == '-99' else iso, name=NAME_FIX.get(iso, p['NAME']), bb=[round(v, 3) for v in bb], polys=out))
    return feats


def cities():
    rows = []
    with zipfile.ZipFile(download(GEONAMES_URL, os.path.join(CACHE, 'cities15000.zip'))) as z:
        for line in io.TextIOWrapper(z.open('cities15000.txt'), encoding='utf-8'):
            c = line.rstrip('\n').split('\t')
            rows.append([c[1], round(float(c[4]), 4), round(float(c[5]), 4), int(c[14] or 0), c[8].lower()])
    rows.sort(key=lambda r: -r[3])
    return rows


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    for name, data in (('countries.json', countries()), ('cities.json', cities())):
        fn = os.path.join(OUT, name)
        json.dump(data, open(fn, 'w'), ensure_ascii=False, separators=(',', ':'))
        print('%s: %d entries, %.0f kB' % (name, len(data), os.path.getsize(fn) / 1e3))
    import shutil
    shutil.copy(os.path.join(OUT, '..', '..', 'example-trips.json'), os.path.join(OUT, '..', 'example-trips.json'))
    print('copied example-trips.json')
