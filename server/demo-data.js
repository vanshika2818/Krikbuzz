export const demoTeams = [
  {
    id: 'india', name: 'India', shortName: 'IND',
    players: [
      ['virat-kohli', 'Virat Kohli', 'Batter'], ['hardik-pandya', 'Hardik Pandya', 'All-rounder'],
      ['suryakumar-yadav', 'Suryakumar Yadav', 'Batter'], ['rishabh-pant', 'Rishabh Pant', 'Wicket-keeper'],
      ['ravindra-jadeja', 'Ravindra Jadeja', 'All-rounder'], ['axar-patel', 'Axar Patel', 'All-rounder'],
      ['arshdeep-singh', 'Arshdeep Singh', 'Bowler'], ['jasprit-bumrah', 'Jasprit Bumrah', 'Bowler'],
      ['mohammed-siraj', 'Mohammed Siraj', 'Bowler'], ['kuldeep-yadav', 'Kuldeep Yadav', 'Bowler'],
      ['varun-chakravarthy', 'Varun Chakravarthy', 'Bowler'],
    ],
  },
  {
    id: 'australia', name: 'Australia', shortName: 'AUS',
    players: [
      ['david-warner', 'David Warner', 'Batter'], ['travis-head', 'Travis Head', 'Batter'],
      ['mitchell-marsh', 'Mitchell Marsh', 'All-rounder'], ['glenn-maxwell', 'Glenn Maxwell', 'All-rounder'],
      ['josh-inglis', 'Josh Inglis', 'Wicket-keeper'], ['marcus-stoinis', 'Marcus Stoinis', 'All-rounder'],
      ['tim-david', 'Tim David', 'Batter'], ['pat-cummins', 'Pat Cummins', 'Bowler'],
      ['mitchell-starc', 'Mitchell Starc', 'Bowler'], ['adam-zampa', 'Adam Zampa', 'Bowler'],
      ['josh-hazlewood', 'Josh Hazlewood', 'Bowler'],
    ],
  },
];

export const initialSimulatorState = (teamId = 'india') => {
  const team = demoTeams.find((item) => item.id === teamId) || demoTeams[0];
  return {
    battingOrder: team.players.map(([id]) => id),
    nextBatterIndex: 2,
    batters: team.players.slice(0, 2).map(([id, name]) => ({ id, name, runs: 0, balls: 0 })),
    overRuns: 0,
    lastOverRuns: 0,
  };
};

export const playerIdByName = new Map(demoTeams.flatMap((team) => team.players.map(([id, name]) => [name.toLowerCase(), id])));

export const commentaryFor = ({ batsman, bowler, batRuns, runs, isWicket }) => {
  if (isWicket) return `OUT! ${bowler} gets the better of ${batsman}.`;
  if (batRuns === 6) return `SIX! ${batsman} launches ${bowler} over the rope.`;
  if (batRuns === 4) return `FOUR! ${batsman} finds the boundary.`;
  return `${batsman} takes ${runs}${runs === 1 ? ' run' : ' runs'} off ${bowler}.`;
};
