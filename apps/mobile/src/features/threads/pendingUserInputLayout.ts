const PENDING_USER_INPUT_MAX_HEIGHT = 560;
const PENDING_USER_INPUT_MIN_HEIGHT = 160;
const PENDING_USER_INPUT_VERTICAL_GAP = 12;

export const ESTIMATED_KEYBOARD_HEIGHT = 336;

/** Card transitions and feed insets must share timing to avoid drift. */
export const USER_INPUT_TOGGLE_DURATION_MS = 220;

export function derivePendingUserInputMaxHeight(input: {
  readonly windowHeight: number;
  readonly keyboardHeight: number;
  readonly navigationHeaderHeight: number;
  readonly composerOverlapHeight: number;
}): number {
  "worklet";
  const availableHeight =
    input.windowHeight -
    Math.max(0, input.keyboardHeight) -
    Math.max(0, input.navigationHeaderHeight) -
    Math.max(0, input.composerOverlapHeight) -
    PENDING_USER_INPUT_VERTICAL_GAP;

  return Math.min(
    PENDING_USER_INPUT_MAX_HEIGHT,
    Math.max(PENDING_USER_INPUT_MIN_HEIGHT, availableHeight),
  );
}

const EMAIL_DRAFT_MIN_VISIBLE_HEIGHT = 120;

/**
 * Computes the available viewport height for composer-mounted email drafts (and the outer
 * `ComposerPanels` when `ThreadComposer` stays visible below it): never crosses the navigation
 * header on short portrait screens and keeps a usable scroll region on landscape screens.
 */
export function deriveEmailDraftPanelMaxHeight(input: {
  readonly windowHeight: number;
  readonly keyboardHeight: number;
  readonly navigationHeaderHeight: number;
  readonly composerOverlapHeight: number;
  readonly outerPadding?: number;
}): number {
  "worklet";
  const totalAboveKeyboard = Math.max(
    0,
    input.windowHeight -
      Math.max(0, input.keyboardHeight) -
      Math.max(0, input.navigationHeaderHeight) -
      PENDING_USER_INPUT_VERTICAL_GAP -
      Math.max(0, input.outerPadding ?? 0),
  );
  const availableHeight = totalAboveKeyboard - Math.max(0, input.composerOverlapHeight);
  const minUsableHeight = Math.min(totalAboveKeyboard, EMAIL_DRAFT_MIN_VISIBLE_HEIGHT);

  return Math.min(PENDING_USER_INPUT_MAX_HEIGHT, Math.max(minUsableHeight, availableHeight));
}
