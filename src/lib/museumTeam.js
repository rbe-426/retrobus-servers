export function isMuseumVolunteer(role) {
  return ['VOLUNTEER', 'BENEVOLE', 'BENEVOLES'].includes(
    String(role || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase()
  );
}

export function museumTeamDirectory(members, users, settings) {
  const memberIds = new Set(members.map(member => member.id));
  const emails = new Set(members.map(member => String(member.email || '').trim().toLowerCase()).filter(Boolean));
  const people = [
    ...members.map(member => ({ ...member, memberId: member.id, userId: null })),
    ...users.filter(user => isMuseumVolunteer(user.role) && !memberIds.has(user.linkedMemberId) && !emails.has(String(user.email || '').trim().toLowerCase()))
      .map(user => ({ ...user, memberId: null, userId: user.id }))
  ];
  const linkedSettings = new Set();
  const records = people.map(person => {
    const saved = settings.find(record => person.memberId
      ? record.data?.memberId === person.memberId
      : record.data?.userId === person.userId);
    if (saved) linkedSettings.add(saved.id);
    const data = saved?.data || {};
    return {
      id: `${person.memberId ? 'member' : 'user'}:${person.id}`,
      memberId: person.memberId, userId: person.userId, settingsId: saved?.id || null,
      nom: [person.firstName, person.lastName].filter(Boolean).join(' ').trim() || person.email,
      email: person.email || '', tel: person.phone || '',
      source: person.userId || isMuseumVolunteer(person.role) ? 'Bénévole' : 'Adhérent',
      role: data.role || '', competences: Array.isArray(data.competences) ? data.competences : [],
      disponibilite: data.disponibilite || ''
    };
  }).sort((a, b) => a.nom.localeCompare(b.nom, 'fr'));
  return { records, unlinkedCount: settings.filter(record => !linkedSettings.has(record.id)).length };
}
