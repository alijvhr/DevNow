// Bind the Ponytail settings tab to its authenticated plugin backend.
export async function mount(container, api) {
    const section = document.createElement('section');
    section.className = 'mx-auto grid max-w-xl gap-5 p-6';
    section.innerHTML = `
        <h2 class="text-xl font-semibold">Ponytail</h2>
        <form class="grid gap-3">
            <label class="grid gap-2">
                Default mode for new sessions
                <select class="rounded-md border bg-background p-2" name="mode" disabled>
                    <option value="off">Off</option>
                    <option value="lite">Lite</option>
                    <option value="full">Full</option>
                    <option value="ultra">Ultra</option>
                </select>
            </label>
            <button type="submit" class="w-fit rounded-md border px-3 py-1.5" disabled>Save default mode</button>
        </form>
        <label class="flex items-center gap-2">
            <input name="band" type="checkbox" disabled>
            Show the Ponytail band in interactive Claude Code
        </label>
        <p class="text-sm text-muted-foreground">Open a Claude session in Shell for the band, session-level mode changes, Review, and Audit.</p>
        <p class="text-sm" role="status"></p>`;
    container.replaceChildren(section);

    const form = section.querySelector('form');
    const mode = form.elements.namedItem('mode');
    const save = form.querySelector('button');
    const band = section.querySelector('[name="band"]');
    const status = section.querySelector('[role="status"]');
    let current;

    async function update(method, route, success = '') {
        [mode, save, band].forEach((control) => { control.disabled = true; });
        try {
            current = await api.rpc(method, route);
            status.textContent = success;
        } catch {
            status.textContent = 'Ponytail settings could not be loaded or saved.';
        }
        if (current) {
            mode.value = current.mode;
            band.checked = current.showBand;
            [mode, save, band].forEach((control) => { control.disabled = false; });
        }
    }

    form.addEventListener('submit', (event) => {
        event.preventDefault();
        void update('POST', '/mode?value=' + encodeURIComponent(mode.value), 'Default mode saved.');
    });
    band.addEventListener('change', () => {
        void update('POST', '/band?value=' + (band.checked ? 'show' : 'hide'), 'Band visibility saved.');
    });
    await update('GET', '/settings');
}

export function unmount(container) {
    container.replaceChildren();
}
