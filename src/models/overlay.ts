// Pi's models with some of their methods replaced. Everything else is the original's, called on the original: Pi's
// ModelRuntime keeps private state that a copy would not have.
import type { Models } from "@earendil-works/pi-ai";

export function overlay(models: Models, own: Partial<Models>): Models {
	return new Proxy(models, {
		get(target, key) {
			if (Object.hasOwn(own, key)) return own[key as keyof Models];
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
