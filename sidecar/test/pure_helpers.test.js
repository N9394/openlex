"use strict"
/**
 * Direct tests for small pure connector helpers that had zero coverage on
 * main: connectors/ukxml.js, connectors/text.js, recipes.js.
 * Fixture-string only, no network, no IO.
 * Run: node --test sidecar/test/pure_helpers.test.js
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const uk = require(path.resolve(__dirname, '../src/connectors/ukxml.js'))
const { decode, entries, tag, attr, dropBlocks, block } = uk
const { sliceSection } = require(path.resolve(__dirname, '../src/connectors/text.js'))
const recipes = require(path.resolve(__dirname, '../src/recipes.js'))
const { expand, RECIPES } = recipes

describe('ukxml decode', () => {
  it('decodes named, numeric, hex entities and CDATA; unescapes amp last', () => {
    assert.equal(decode('A&amp;B &lt;x&gt; &quot;q&#39; &apos;s&#39; &#65; &#x42;'), "A&B <x> \"q' 's' A B")
    assert.equal(decode('<![CDATA[<b>hi</b>]]>'), '<b>hi</b>')
    assert.equal(decode(null), '')
    assert.equal(decode(undefined), '')
  })
})

describe('ukxml entries/tag/attr', () => {
  it('entries() returns <entry> blocks, [] when none', () => {
    const xml = '<feed><entry><id>1</id></entry><entry><id>2</id></entry></feed>'
    assert.deepEqual(entries(xml).map((e) => tag(e, 'id')), ['1', '2'])
    assert.deepEqual(entries('<feed></feed>'), [])
  })

  it('tag() reads namespaced content and returns null when missing', () => {
    assert.equal(tag('<root><tna:uri>https://x</tna:uri></root>', 'tna:uri'), 'https://x')
    assert.equal(tag('<root><id>  7  </id></root>', 'id'), '7')
    assert.equal(tag('<root/>', 'id'), null)
  })

  it('attr() reads an attribute, optionally constrained by where', () => {
    assert.equal(attr('<ukm:Year Value="2024"/>', 'ukm:Year', 'Value'), '2024')
    assert.equal(attr('<a x="1" href="y"/>', 'a', 'href', 'x="1"'), 'y')
    assert.equal(attr('<a href="y"/>', 'a', 'href', 'x="1"'), null)
    assert.equal(attr('<a x="1"/>', 'a', 'href'), null)
  })
})

describe('ukxml dropBlocks/block (balanced)', () => {
  const src = '<div><div class="note keep">A</div><div class="commentary">DROP<p>inner</p></div><p>tail</p></div>'

  it('dropBlocks removes matching elements including nested content', () => {
    assert.equal(dropBlocks(src, 'div', 'commentary'), '<div><div class="note keep">A</div><p>tail</p></div>')
  })

  it('block returns the first matching element or null', () => {
    assert.equal(block(src, 'div', 'note'), '<div class="note keep">A</div>')
    assert.equal(block(src, 'div', 'missing'), null)
  })

  it('returns src unchanged when no match (and tolerates self-closing tags in src)', () => {
    const s = '<div><br class="x"/><p>ok</p></div>'
    assert.equal(dropBlocks(s, 'span', 'x'), s)
    assert.equal(dropBlocks('<div><img class="ad"/></div>', 'img', 'ad'), '<div></div>')
  })
})

describe('text sliceSection', () => {
  const t = 'Preamble\n§ 1 Start\nbody 1\n§ 2 Next\nbody 2\n§ 10 End\nbody 10'

  it('slices a § section to the next heading of same kind', () => {
    assert.equal(sliceSection(t, '1'), '§ 1 Start\nbody 1')
    assert.equal(sliceSection(t, '2'), '§ 2 Next\nbody 2')
    assert.equal(sliceSection(t, '10'), '§ 10 End\nbody 10')
  })

  it('accepts a prefixed number and returns null when absent/empty', () => {
    assert.equal(sliceSection(t, '§ 2'), '§ 2 Next\nbody 2')
    assert.equal(sliceSection(t, '3'), null)
    assert.equal(sliceSection(t, ''), null)
    assert.equal(sliceSection(t, '§'), null)
  })

  it('supports custom markers (CZ Čl./Článok)', () => {
    const cz = 'Úvod\nČl. 5 První\ntext\nČl. 6 Druhý\nmore'
    assert.equal(sliceSection(cz, '5', 'Čl\\.|Článok'), 'Čl. 5 První\ntext')
    assert.equal(sliceSection(cz, '6', 'Čl\\.|Článok'), 'Čl. 6 Druhý\nmore')
  })
})

describe('recipes expand', () => {
  it('passes through plain messages and unknown recipes', () => {
    assert.equal(expand('plain'), 'plain')
    assert.equal(expand('[recipe:unknown] hi'), '[recipe:unknown] hi')
    assert.equal(expand(null), null)
  })

  it('expands a known recipe and preserves the user text', () => {
    const key = '__test_demo__'
    const prev = RECIPES[key]
    RECIPES[key] = { prompt: 'DO THING' }
    try {
      assert.equal(expand(`[recipe:${key}] my case`), 'DO THING\n\nmy case')
      assert.equal(RECIPES[key].prompt, 'DO THING')
    } finally {
      if (prev === undefined) delete RECIPES[key]; else RECIPES[key] = prev
    }
  })
})
