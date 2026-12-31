/**
 * Drawing a list again without touching the rows that stay the same. A row rebuilt from the same HTML
 * blinks (token icons start hidden until they have loaded), scrolls back and closes its open popup.
 */

// Row element -> { key, html, images } as it was drawn: icons and address labels change in place later
const drawn = new WeakMap();

/**
 * Make `container` show these rows, [{ key, html }] with one element each. A row with the same HTML as
 * before keeps its element. A row that changed gets a new one, with the images the old one had loaded.
 */
export function drawRows(container, rows) {
	const before = new Map();
	for (const element of container.children) {
		if (drawn.has(element)) before.set(drawn.get(element).key, element);
	}

	const elements = rows.map(({ key, html }) => {
		const old = before.get(key);
		before.delete(key);
		return old && drawn.get(old).html === html ? old : createRow(container, key, html, old);
	});

	// First out with what goes, so that the rows that stay don't have to move
	const kept = new Set(elements);
	[...container.childNodes].filter(node => !kept.has(node)).forEach(node => node.remove());

	let next = container.firstChild;
	for (const element of elements) {
		if (element === next) {
			next = next.nextSibling;
		} else {
			container.insertBefore(element, next);
		}
	}
}

function createRow(container, key, html, old) {
	// Parsed in a copy of the container: a <tr> needs a table body around it
	const holder = container.cloneNode(false);
	holder.innerHTML = html;
	const element = holder.firstElementChild;

	const oldImages = old ? drawn.get(old).images : [];
	const images = [...element.querySelectorAll('img')].map(image => {
		const imageHtml = image.outerHTML;
		const i = oldImages.findIndex(other => other.html === imageHtml);
		if (i === -1) return { html: imageHtml, image };

		const [same] = oldImages.splice(i, 1);
		image.replaceWith(same.image);
		return same;
	});

	drawn.set(element, { key, html, images });
	return element;
}
