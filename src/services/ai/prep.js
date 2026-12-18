const { CHAT_SYSTEM_PROMPT } = require('./prompts');

const PREP_QUESTION = 'What should I prepare more of tomorrow?';
const PREP_SYSTEM = CHAT_SYSTEM_PROMPT + [
  '',
  'Answer in at most 65 words for the named active cafe only.',
  'If unavailable, explain why and suggest checking Planning or importing fresh sales. Give no quantities.',
  'If checkMenu is true, advise checking unresolved menu items first.',
  'Describe selected forecast increases for tomorrow versus today. The two lists cover leading items only.',
  'Choose up to three food items and one drink from forecastRows. Copy each name, forecast and (+increase) exactly.',
  'Never give totals, sums, averages, percentages or product counts. Omitted items are unknown.',
  'If there are no increases, say no increases were found among comparable leading products.',
  'Remind the owner to check usable stock. No invented safety stock or causal claims.',
].join(' ');

// Only the standalone portal shortcut has a fixed comparison. Preserve the
// operator's prior turns and full context for every follow-up.
const prepContext = (context, messages) => {
  if (messages.length !== 1 || messages[0].content !== PREP_QUESTION) return null;
  const today = context.upcomingForecasts.find(day => day.relativeDay === 'today');
  const tomorrow = context.upcomingForecasts.find(day => day.relativeDay === 'tomorrow');
  const result = {
    cafe: context.activeLocation?.name, today: context.currentDate?.date, tomorrow: tomorrow?.date,
    checkMenu: Boolean(context.menuItemIssues?.length), forecastRows: [],
  };
  for (const [date, day] of [['Today', today], ['Tomorrow', tomorrow]]) {
    if (day?.status === 'closed') return { ...result, unavailable: date + ' is closed' };
    if (day?.status !== 'ready' || !day.topItems.length) return { ...result, unavailable: date + ' has no ready forecast' };
    if (!Number.isFinite(day.staleDays) || day.staleDays > 30) {
      return { ...result, unavailable: date + ' lacks recent sales evidence' };
    }
  }

  const prior = new Map(today.topItems.map(row => [row.itemName, row.predictedQty]));
  let matches = 0;
  for (const { itemName, predictedQty } of tomorrow.topItems) {
    const previous = prior.get(itemName);
    if (!Number.isFinite(previous) || !Number.isFinite(predictedQty)) continue;
    matches += 1;
    if (predictedQty > previous && predictedQty >= 2) {
      result.forecastRows.push({ product: itemName, forecast: predictedQty, increase: predictedQty - previous });
    }
  }
  if (!matches) return { ...result, unavailable: 'No comparable leading items' };
  result.forecastRows.sort((a, b) => b.increase - a.increase);
  return result;
};

module.exports = { PREP_SYSTEM, prepContext };
