import { Markup } from '@lesomnus/flux-react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Linking, StyleSheet } from 'react-native';

const styleOf = (text: string) => StyleSheet.flatten(screen.getByText(text).props['style']);
let opened: jest.SpyInstance;
beforeEach(() => {
	opened = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
});
afterEach(() => opened.mockRestore());

it('draws the markup as Text within Text', async () => {
	await render(<Markup format="markdown" name={(id) => ({ p_1: 'Ada' })[id]} style={{ fontSize: 20 }} body={'a **b _c_** ~~d~~ `e` <@p_1> <@p_2> :party:\n\n> said\n\n3. x\n4. y\n\n```\nl1\nl2\n```'} />);
	expect(screen.getByText('a b c d e @Ada @p_2 :party:').props['style']).toEqual({ fontSize: 20 });
	expect(styleOf('b c')).toMatchObject({ fontWeight: 'bold' });
	expect(styleOf('c')).toMatchObject({ fontStyle: 'italic' });
	expect(styleOf('d')).toMatchObject({ textDecorationLine: 'line-through' });
	expect(styleOf('e')).toMatchObject({ fontFamily: 'Menlo' }); // the preset is an iPhone
	expect(styleOf('@Ada')).toMatchObject({ fontWeight: '600' });
	expect(StyleSheet.flatten(screen.getByText('said').parent!.props['style'])).toMatchObject({ borderStartWidth: 3 });
	for (const text of ['3. ', 'x', '4. ', 'y', 'l1\nl2']) expect(screen.getByText(text)).toBeTruthy();
});

it('leaves marks as they are on a plain board, and links', async () => {
	await render(<Markup body={'**a** https://x.example/@ada'} />);
	expect(screen.getByText('**a** https://x.example/@ada')).toBeTruthy();
	await fireEvent.press(screen.getByRole('link'));
	expect(opened).toHaveBeenCalledWith('https://x.example/@ada');
});

it('opens http and https and nothing else', async () => {
	await render(<Markup format="markdown" body={'[a](http://x.example/) [m](mailto:a@x.example) [j](javascript:alert(1)) [t](tel:112) [i](intent://x) [u](https://u:p@x.example)'} />);
	expect(screen.getAllByRole('link').map((l) => l.props['children'])).toEqual([['a']]);
	await fireEvent.press(screen.getByText('m'));
	expect(opened).not.toHaveBeenCalled();
	opened.mockRejectedValue(new Error('no app for it'));
	await fireEvent.press(screen.getByText('a'));
	expect(opened.mock.calls).toEqual([['http://x.example/']]);
});

it('hands a link to the app that asks for it, and takes its styles', async () => {
	const onLink = jest.fn();
	await render(<Markup format="markdown" body="[a](https://x.example/b)" onLink={onLink} styles={{ link: { color: 'red' } }} />);
	expect(styleOf('a')).toMatchObject({ color: 'red', textDecorationLine: 'underline' });
	await fireEvent.press(screen.getByRole('link'));
	expect(onLink).toHaveBeenCalledWith('https://x.example/b');
	expect(opened).not.toHaveBeenCalled();
});

it('shows a spoiler once it is pressed', async () => {
	await render(<Markup format="markdown" body="||the [butler](https://x.example)||" />);
	expect(screen.queryByText(/butler/)).toBeNull();
	await fireEvent.press(screen.getByLabelText('Spoiler'));
	expect(screen.getByText('the butler')).toBeTruthy();
});

it("finds links with React Native's own URL", async () => {
	const { URL: own } = globalThis;
	globalThis.URL = (jest.requireActual('react-native/Libraries/Blob/URL') as { URL: typeof URL }).URL;
	try {
		await render(<Markup format="markdown" body={'https://x.example/@ada/post [b](https://x.example) [c](https://u:p@x.example/) [d](javascript:1)'} />);
	} finally {
		globalThis.URL = own;
	}
	expect(screen.getAllByRole('link')).toHaveLength(2);
	await fireEvent.press(screen.getByText('https://x.example/@ada/post'));
	expect(opened).toHaveBeenCalledWith('https://x.example/@ada/post');
});
