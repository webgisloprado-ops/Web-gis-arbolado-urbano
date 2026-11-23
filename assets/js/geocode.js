// ============================================================================
// geocode.js — búsqueda de direcciones y lugares (gratuita, sin claves)
// ----------------------------------------------------------------------------
// Esri World Geocoder: tiene la numeración de casas de Chile (p. ej. «San
//   Ricardo 876, Lo Prado»). Se usa sin guardar resultados (forStorage=false),
//   solo para ubicar en el mapa.
// Photon (OpenStreetMap): complementa con lugares de interés y nombres.
// Ambos se consultan a la vez; si uno falla se usa el otro. Los resultados se
// priorizan cerca de Lo Prado, pero pueden estar en cualquier parte.
// ============================================================================
import { el } from './util.js';

export const CENTRO = { lat: -33.447, lng: -70.723 };
const ESRI = 'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates';
const PHOTON = 'https://photon.komoot.io/api/';
const cache = new Map();
const uniq = parts => [...new Set(parts.filter(Boolean))];

const PRECISION = {
  PointAddress: 'Número exacto', Subaddress: 'Número exacto',
  StreetAddress: 'Número aproximado', StreetAddressExt: 'Número aproximado',
  StreetInt: 'Intersección', StreetName: 'Calle', StreetMidBlock: 'Calle',
};
const tidyStreet = s => String(s || '').replace(/^(Calle|Pasaje)\s+/i, m => (/pasaje/i.test(m) ? 'Pasaje ' : ''));

async function buscarEsri(q, signal) {
  const params = new URLSearchParams({
    SingleLine: q, f: 'json', maxLocations: '5', location: `${CENTRO.lng},${CENTRO.lat}`,
    forStorage: 'false', outFields: 'Addr_type,PlaceName,StAddr,Nbrhd,City,Region,CntryName,Country',
  });
  const res = await fetch(`${ESRI}?${params}`, { signal });
  if (!res.ok) throw new Error(`Esri ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`Esri ${data.error.code}`);
  return (data.candidates || [])
    .filter(c => c.score >= 80 && Number.isFinite(c.location?.x) && Number.isFinite(c.location?.y))
    .map(c => {
      const a = c.attributes || {};
      const calle = tidyStreet(a.StAddr);
      const titulo = a.PlaceName || calle || a.City || c.address.split(',')[0];
      const sub = uniq([a.PlaceName && calle, a.Nbrhd, a.City, a.Region, a.Country !== 'CHL' && a.CntryName]).filter(x => x && x !== titulo).join(', ');
      return { id: `esri:${c.location.y.toFixed(6)},${c.location.x.toFixed(6)}`, titulo, sub, precision: PRECISION[a.Addr_type] || null, lat: c.location.y, lng: c.location.x };
    });
}

async function buscarPhoton(q, signal) {
  const params = new URLSearchParams({ q, limit: '6', lat: String(CENTRO.lat), lon: String(CENTRO.lng) });
  const res = await fetch(`${PHOTON}?${params}`, { signal });
  if (!res.ok) throw new Error(`Photon ${res.status}`);
  const data = await res.json();
  const out = [];
  for (const f of data.features || []) {
    const [lng, lat] = f.geometry?.coordinates || [];
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const p = f.properties || {};
    const calle = p.street ? uniq([p.street, p.housenumber]).join(' ') : null;
    const titulo = p.name || calle || p.city || p.state || p.country || 'Lugar';
    const sub = uniq([p.name && calle, p.district || p.locality, p.city, p.state !== p.city && p.state, p.countrycode !== 'CL' && p.country]).filter(x => x && x !== titulo).join(', ');
    out.push({ id: `osm:${p.osm_type}${p.osm_id}`, titulo, sub, precision: p.housenumber ? 'Número exacto' : p.type === 'street' ? 'Calle' : null, lat, lng });
  }
  return out;
}

// Mismo nombre a menos de ~200 m: es el mismo lugar.
const cerca = (a, b) => Math.abs(a.lat - b.lat) < 0.002 && Math.abs(a.lng - b.lng) < 0.002;
const normTitulo = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/^(avenida|av\.?|calle|pasaje)\s+/, '');

export async function buscarDireccion(texto, { signal } = {}) {
  const q = texto.trim();
  if (q.length < 3) return [];
  const key = q.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  const [esri, osm] = await Promise.allSettled([buscarEsri(q, signal), buscarPhoton(q, signal)]);
  if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
  if (esri.status === 'rejected' && osm.status === 'rejected') throw new Error('No se pudo buscar direcciones. Revisa tu conexión.');
  const out = [];
  for (const r of [...(esri.value || []), ...(osm.value || [])]) {
    if (out.some(x => normTitulo(x.titulo) === normTitulo(r.titulo) && cerca(x, r))) continue;
    out.push(r);
    if (out.length >= 7) break;
  }
  cache.set(key, out);
  if (cache.size > 100) cache.delete(cache.keys().next().value);
  return out;
}

// Distancia en metros entre dos puntos (haversine).
export function distanciaM(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Componente: campo de búsqueda con lista de resultados (teclado y mouse).
// onSelect(lugar) recibe { titulo, sub, precision, lat, lng }.
export function buscadorDirecciones({ onSelect, placeholder = 'Buscar dirección (ej.: San Ricardo 876)…', id } = {}) {
  const wrap = el('div', { class: 'geo-search' });
  const input = el('input', { class: 'input', type: 'search', placeholder, autocomplete: 'off', id: id || null, 'aria-label': 'Buscar dirección', role: 'combobox', 'aria-expanded': 'false' });
  const lista = el('div', { class: 'geo-results', role: 'listbox', hidden: true });
  wrap.append(input, lista);
  let ctrl = null, timer = null, resultados = [], activo = -1;

  const cerrar = () => { lista.hidden = true; input.setAttribute('aria-expanded', 'false'); activo = -1; };
  const elegir = r => { input.value = r.titulo + (r.sub ? `, ${r.sub}` : ''); cerrar(); onSelect && onSelect(r); };
  const pintar = (estado) => {
    lista.innerHTML = '';
    if (estado) lista.append(el('div', { class: 'geo-state', text: estado }));
    resultados.forEach((r, i) => lista.append(el('button', {
      type: 'button', class: 'geo-item' + (i === activo ? ' on' : ''), role: 'option',
      onmousedown: e => e.preventDefault(), onclick: () => elegir(r),
    }, [
      el('span', { class: 'geo-title' }, [el('strong', { text: r.titulo }), r.precision ? el('span', { class: 'badge badge-gray', style: 'margin-left:6px;font-size:.68rem', text: r.precision }) : null]),
      r.sub ? el('span', { class: 'geo-sub', text: r.sub }) : null,
    ])));
    if (resultados.length) lista.append(el('div', { class: 'geo-attr', text: 'Direcciones: Esri · © OpenStreetMap (Photon)' }));
    lista.hidden = !estado && !resultados.length;
    input.setAttribute('aria-expanded', String(!lista.hidden));
  };

  input.addEventListener('input', () => {
    clearTimeout(timer); if (ctrl) ctrl.abort();
    const q = input.value.trim();
    if (q.length < 3) { resultados = []; cerrar(); return; }
    timer = setTimeout(async () => {
      ctrl = new AbortController();
      resultados = []; pintar('Buscando…');
      try {
        resultados = await buscarDireccion(q, { signal: ctrl.signal });
        activo = resultados.length ? 0 : -1;
        pintar(resultados.length ? '' : 'Sin resultados. Prueba con calle, número y comuna.');
      } catch (e) { if (e.name !== 'AbortError') { resultados = []; pintar(e.message); } }
    }, 350);
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' && resultados.length) { e.preventDefault(); activo = (activo + 1) % resultados.length; pintar(''); }
    else if (e.key === 'ArrowUp' && resultados.length) { e.preventDefault(); activo = (activo - 1 + resultados.length) % resultados.length; pintar(''); }
    else if (e.key === 'Enter' && activo >= 0 && resultados[activo]) { e.preventDefault(); elegir(resultados[activo]); }
    else if (e.key === 'Escape') cerrar();
  });
  input.addEventListener('blur', () => setTimeout(cerrar, 150));
  input.addEventListener('focus', () => { if (resultados.length) pintar(''); });
  wrap.input = input;
  return wrap;
}
