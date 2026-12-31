// Near-duplicate tasks the app hides, by tau2's task number. Each kept task is followed by the ones it replaces.
// We kept the task that best shows a bad customer experience. Text and voice are separate, so each has its own picks.
// To bring a task back, delete it here.
const replaced = {
  'retail-text': {
    1: [0], 4: [2, 3], 6: [5, 7, 8, 9], 11: [10], 13: [12], 25: [26], 31: [32], 33: [34], 37: [36, 38],
    41: [42], 46: [47], 55: [54], 56: [57], 60: [61], 62: [63], 67: [68], 71: [72], 82: [83, 84], 86: [85],
    91: [92], 93: [94, 95], 97: [96], 98: [99], 102: [101], 104: [103], 110: [109], 112: [111],
  },
  'retail-voice': {
    1: [0], 4: [2, 3], 9: [5, 6, 7, 8], 11: [10], 13: [12], 26: [25], 32: [31], 33: [34], 37: [36, 38],
    41: [42], 47: [46], 54: [55], 56: [57], 60: [61], 63: [62], 68: [67], 72: [71], 84: [82, 83], 86: [85],
    91: [92], 93: [94, 95], 97: [96], 98: [99], 101: [102], 103: [104], 109: [110], 111: [112],
  },
  'airline-text': { 16: [15] },
};

export const isArchived = ({ dataset, task }) => Object.values(replaced[dataset]).flat().includes(task);
