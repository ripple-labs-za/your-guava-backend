// Q-16 (walk 4 F-1): which scored days count toward accuracy. One rule for the headline (/forecasts/accuracy), the
// weekly figures and History, so the three always agree.
//
// Not counted:
// - building_history: the day was still building history (availability.status insufficient_data).
// - default_hours: the day was closed only by the default trading hours. The owner never saved hours and nothing in
//   Factors closed it; the default schedule closes Sunday until that weekday has sales. The forecast said "closed",
//   the cafe traded, and scoring that 0% measures the default, not the forecast.
// Saved hours and closure events are the owner's word, so a day they close still counts. A partial closure counts as
// the owner's word too: partial closures that cover the whole day are what close it on a day the schedule opens.
const CLOSURE_EVENT_TYPES = ['closure', 'partial_closure'];

const NOT_COUNTED = { BUILDING_HISTORY: 'building_history', DEFAULT_HOURS: 'default_hours' };

const notCountedReason = (forecast) => {
  const availability = forecast?.availability || {};
  if (availability.status === 'insufficient_data') return NOT_COUNTED.BUILDING_HISTORY;
  const ownerClosed = (forecast?.signals?.events || []).some((event) => CLOSURE_EVENT_TYPES.includes(event?.type));
  if (availability.status === 'closed' && availability.scheduleSource === 'default' && !ownerClosed) {
    return NOT_COUNTED.DEFAULT_HOURS;
  }
  return null;
};

// The same rule as a query. `$nin` on an array field matches when no element's type is listed, and when there are none.
const DEFAULT_HOURS_CLOSURE = {
  'availability.status': 'closed',
  'availability.scheduleSource': 'default',
  'signals.events.type': { $nin: CLOSURE_EVENT_TYPES },
};
const COUNTED_FILTER = { 'availability.status': { $ne: 'insufficient_data' }, $nor: [DEFAULT_HOURS_CLOSURE] };

// The two response fields History, Planning's recent days and Ask Guava's context carry beside a day's accuracy (PL-03).
const accuracyScopeFields = (forecast) => {
  const reason = notCountedReason(forecast);
  return { countsTowardAccuracy: reason === null, notCountedReason: reason };
};

module.exports = { notCountedReason, accuracyScopeFields, NOT_COUNTED, DEFAULT_HOURS_CLOSURE, COUNTED_FILTER };
