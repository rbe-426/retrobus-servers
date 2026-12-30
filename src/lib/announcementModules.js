export function validateAnnouncementModules(raw, announcements) {
  if (raw == null) return { value: null };
  const fail = message => { throw new TypeError(`Modules d'annonces : ${message}`); };
  const object = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('objet attendu.');
    return value;
  };
  const text = (value, max = 500) => {
    if (value == null) return '';
    if (typeof value !== 'string' || value.length > max) fail('texte invalide ou trop long.');
    return value;
  };
  const number = (value, min, max) => {
    if (!Number.isInteger(value) || value < min || value > max) fail(`nombre attendu entre ${min} et ${max}.`);
    return value;
  };
  const list = (value, max) => {
    if (!Array.isArray(value) || value.length > max) fail(`liste attendue (maximum ${max}).`);
    return value;
  };
  const boolean = value => {
    if (typeof value !== 'boolean') fail('case activée/désactivée invalide.');
    return value;
  };
  const direction = value => {
    if (value == null || value === '') return '';
    if (!['ALLER', 'RETOUR'].includes(value)) fail('sens invalide.');
    return value;
  };
  const sequence = value => {
    object(value);
    return {
      enabled: boolean(value.enabled),
      distanceMeters: number(value.distanceMeters, 0, 2000),
      blocks: list(value.blocks, 40).map(block => {
        object(block);
        if (!['TEXT', 'STOP', 'LINE', 'DIRECTION', 'TRAFFIC', 'PAUSE', 'EXISTING'].includes(block.kind)) fail('type de bloc inconnu.');
        const announcementId = text(block.announcementId, 40);
        if (block.kind === 'EXISTING' && !announcements.some(a => a.id === announcementId)) fail('annonce référencée introuvable.');
        return {
          kind: block.kind, text: text(block.text), announcementId,
          pauseMs: number(block.pauseMs, 0, 10000), rate: number(block.rate, 50, 150), pitch: number(block.pitch, -10, 10)
        };
      })
    };
  };
  try {
    object(raw);
    const seen = new Set();
    const value = {
      enabled: boolean(raw.enabled), before: sequence(raw.before), arrival: sequence(raw.arrival),
      intro: sequence(raw.intro ?? { enabled: false, distanceMeters: 150, blocks: [] }),
      welcome: sequence(raw.welcome ?? { enabled: false, distanceMeters: 150, blocks: [] }),
      terminus: sequence(raw.terminus ?? { enabled: false, distanceMeters: 150, blocks: [] }),
      lines: list(raw.lines ?? [], 400).map(item => {
        object(item);
        const line = {
          line: text(item.line, 80), direction: direction(item.direction),
          custom: item.custom == null ? true : boolean(item.custom),
          lineText: text(item.lineText), destination: text(item.destination),
          before: sequence(item.before), arrival: sequence(item.arrival),
          intro: sequence(item.intro), welcome: sequence(item.welcome), terminus: sequence(item.terminus)
        };
        if (!line.direction) fail('sens de ligne obligatoire.');
        const key = JSON.stringify(['line', line.line, line.direction]);
        if (seen.has(key)) fail('ligne et sens dupliqués.');
        seen.add(key);
        return line;
      }),
      traffic: list(raw.traffic, 200).map(item => {
        object(item);
        return { line: text(item.line, 80), text: text(item.text, 800) };
      }),
      stops: list(raw.stops, 10000).map(item => {
        object(item);
        if (!Number.isFinite(item.lat) || Math.abs(item.lat) > 90 || !Number.isFinite(item.lng) || Math.abs(item.lng) > 180) fail('coordonnées invalides.');
        const stop = {
          line: text(item.line, 80), city: text(item.city, 80), label: text(item.label, 120),
          direction: direction(item.direction),
          lat: item.lat, lng: item.lng, stopText: text(item.stopText), lineText: text(item.lineText), directionText: text(item.directionText),
          custom: boolean(item.custom), before: sequence(item.before), arrival: sequence(item.arrival)
        };
        const key = JSON.stringify([stop.line, stop.direction, stop.city, stop.label, stop.lat, stop.lng]);
        if (seen.has(key)) fail('arrêt dupliqué.');
        seen.add(key);
        return stop;
      })
    };
    return { value };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { error: error.message };
  }
}
