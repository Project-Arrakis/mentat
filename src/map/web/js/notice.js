// notice.js -- the plain line shown at the top of the chart when something is missing. Says only what is true.

// hasPicture: the map has a base picture. points: how many places and live objects the page holds.
// loaded: the first answer for the places has arrived (so "none" is a fact, not "not yet asked").
// Returns the text, or null when there is nothing to say.
export function chartNotice({ hasPicture, points, loaded }) {
  const noPoints = Boolean(loaded) && points === 0;
  if (!hasPicture) return noPoints ? "No map picture loaded, no points yet" : "No map picture loaded";
  return noPoints ? "No points yet" : null;
}
