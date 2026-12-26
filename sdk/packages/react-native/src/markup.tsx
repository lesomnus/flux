import { type Block, type Inline, parse, safeURL } from '@lesomnus/flux-content';
import { type ReactNode, useMemo, useState } from 'react';
import { Linking, Platform, type StyleProp, Text, type TextStyle, View, type ViewStyle } from 'react-native';

/** The looks of what a body has in it; each goes on top of the built-in one. */
export interface MarkupStyles {
	bold?: TextStyle;
	italic?: TextStyle;
	strike?: TextStyle;
	/** Of what stands for a spoiler until it is pressed. */
	spoiler?: TextStyle;
	code?: TextStyle;
	link?: TextStyle;
	mention?: TextStyle;
	/** The box around a quote. */
	quote?: ViewStyle;
}

export interface MarkupProps {
	body: string;
	/** `content.format` of the room or the board. Until it is known, and without it, a body is `plain`: links and mentions only. */
	format?: 'plain' | 'markdown' | undefined;
	/** The name of a participant, for a mention. Without one the id shows. */
	name?: (id: string) => string | undefined;
	/** Of the text. */
	style?: StyleProp<TextStyle>;
	styles?: MarkupStyles;
	/** What a press on a link does, for `http:` and `https:` alone; others are text. It opens the link by default. */
	onLink?: (url: string) => void;
}

const looks = {
	bold: { fontWeight: 'bold' },
	italic: { fontStyle: 'italic' },
	strike: { textDecorationLine: 'line-through' },
	spoiler: { color: '#888' },
	get code(): TextStyle {
		return { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', backgroundColor: '#8882' };
	},
	link: { color: '#2459d3', textDecorationLine: 'underline' },
	mention: { fontWeight: '600' },
	quote: { borderStartWidth: 3, borderStartColor: '#8888', paddingStart: 8 },
} satisfies MarkupStyles;

const open = (url: string): void => {
	// It rejects where no app takes it, and there is nothing to be done about that.
	Linking.openURL(url).catch(() => {});
};

/**
 * The body of a message as React Native draws it: `Text` within `Text`, and a `View` for each quote and
 * list. There is no HTML in it and no web view. Images show as links and emoji of the board as `:name:`.
 */
export function Markup({ body, format = 'plain', name, style, styles, onLink = open }: MarkupProps): ReactNode {
	const blocks = useMemo(() => parse(body, { format }), [body, format]);
	const look = (kind: keyof typeof looks) => [looks[kind], styles?.[kind]] as StyleProp<TextStyle>;

	const inline = (nodes: Inline[]): ReactNode[] => nodes.map(one);
	const one = (n: Inline, i: number): ReactNode => {
		switch (n.type) {
			case 'text':
				return n.text;
			case 'break':
				return '\n';
			case 'code':
				return <Text key={i} style={look('code')}>{n.text}</Text>;
			case 'bold':
			case 'italic':
			case 'strike':
				return <Text key={i} style={look(n.type)}>{inline(n.children)}</Text>;
			case 'spoiler':
				return <Spoiler key={i} style={look('spoiler')}>{inline(n.children)}</Spoiler>;
			case 'link': {
				const url = safeURL(n.href);
				if (!url || !/^https?:/i.test(url)) return <Text key={i}>{inline(n.children)}</Text>;
				return <Text key={i} accessibilityRole="link" style={look('link')} onPress={() => onLink(url)}>{inline(n.children)}</Text>;
			}
			case 'mention':
				return <Text key={i} style={look('mention')}>@{name?.(n.id) ?? n.id}</Text>;
			case 'emoji':
				return `:${n.name}:`;
			case 'image':
				return n.alt || n.src;
		}
	};
	const block = (n: Block, i: number): ReactNode => {
		switch (n.type) {
			case 'paragraph':
				return <Text key={i} style={style}>{inline(n.children)}</Text>;
			case 'code':
				return <Text key={i} style={[style, look('code')]}>{n.text}</Text>;
			case 'quote':
				return <View key={i} style={[looks.quote, styles?.quote]}>{n.children.map(block)}</View>;
			case 'list':
				return n.items.map((item, at) => (
					<View key={`${i}.${at}`} style={{ flexDirection: 'row' }}>
						<Text style={style}>{n.ordered ? `${n.start + at}. ` : '• '}</Text>
						<View style={{ flexShrink: 1 }}>{item.map(block)}</View>
					</View>
				));
		}
	};
	return <View style={{ gap: 4 }}>{blocks.map(block)}</View>;
}

/** What is in it is not drawn before it is pressed, so nothing in there can show through or be read out. */
function Spoiler({ style, children }: { style: StyleProp<TextStyle>; children: ReactNode }): ReactNode {
	const [shown, setShown] = useState(false);
	if (shown) return <Text>{children}</Text>;
	return <Text accessibilityRole="button" accessibilityLabel="Spoiler" style={style} onPress={() => setShown(true)}>▒▒▒</Text>;
}
