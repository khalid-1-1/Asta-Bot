export function isInteractiveMode() {
    return Boolean(
        process.stdout.isTTY ||
        process.env.FORCE_THEME === 'true' ||
        process.env.TERMUX_VERSION
    );
}

export default { isInteractiveMode };
