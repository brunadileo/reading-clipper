// The two choices about finishing waiting saves in Safari on the Mac. The other browsers
// read a page out of sight. Here a tab shows in the tab bar for each one, so both are careful.

/** How many saves one automatic check reads at most, each in a tab of its own. A press on "Finish now" takes more. */
export const SAFARI_TABS_PER_CHECK = 3;

/**
 * Whether the switch in the popup is on before anyone touched it. It takes access to every
 * website first: until that is given the switch shows off, and no tab is opened.
 */
export const SAFARI_STARTS_ON = true;

/**
 * Where the clipper keeps when the popup told, once, that articles will open in tabs. Access
 * can be given without seeing the switch, so until this is there no tab is opened.
 */
export const TOLD_KEY = 'finish:toldAt';
