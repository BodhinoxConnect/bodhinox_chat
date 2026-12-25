/** A marked text (shop-rich-text.ts) drawn by React: paragraphs, lists, bold, italic and links, never HTML from outside. */
import { Fragment, type ReactNode } from 'react';
import { parseRichText, type RichPiece } from '@/lib/commerce/shop-rich-text';
import { ShopLink } from './shop-link';
import css from './shop.module.css';

function Piece({ piece, base }: { piece: RichPiece; base: string }) {
  let words: ReactNode = piece.text;
  if (piece.italic) words = <em>{words}</em>;
  if (piece.bold) words = <strong>{words}</strong>;
  return piece.link ? <ShopLink link={piece.link} base={base}>{words}</ShopLink> : words;
}
const Line = ({ line, base }: { line: RichPiece[]; base: string }) => line.map((piece, i) => <Piece key={i} piece={piece} base={base} />);

/** `name` is the field the text comes from: the builder finds it by `data-rich` to type in it. */
export function RichText({ text, base, name = 'text', className = '' }: { text: string; base: string; name?: string; className?: string }) {
  return (
    <div data-rich={name} className={`${css.rich} ${className}`}>
      {parseRichText(text).map(({ kind, lines, start }, i) => {
        if (kind === 'p') return <p key={i}>{lines.map((line, j) => <Fragment key={j}>{j > 0 && <br />}<Line line={line} base={base} /></Fragment>)}</p>;
        const List = kind;
        return <List key={i} start={start}>{lines.map((line, j) => <li key={j}><Line line={line} base={base} /></li>)}</List>;
      })}
    </div>
  );
}
