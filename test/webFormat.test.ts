import test from 'node:test';
import assert from 'node:assert/strict';
import { breakAfterScheme, stratumUrl } from '../web/src/lib/format.ts';

/*
 * The operator's HTML on the home page (config.json website.branding.home).
 * An address in <code> gets one place to break, after its scheme; nothing
 * else of the HTML may change, or a link would point somewhere else.
 */

test('an address in <code> can break after its scheme', () => {
    assert.equal(
        breakAfterScheme(
            '<li>Low: <code>stratum+tcp://pool.example:3311</code> — diff 1</li>' +
                '<p><code class="x">miner -o stratum+tcp://pool.example:3311 -u A.b</code></p>'
        ),
        '<li>Low: <code>stratum+tcp://<wbr>pool.example:3311</code> — diff 1</li>' +
            '<p><code class="x">miner -o stratum+tcp://<wbr>pool.example:3311 -u A.b</code></p>'
    );
});

test('every address of a <code>, also one inside a link there', () => {
    assert.equal(
        breakAfterScheme(
            "<CODE>a://b c://d</CODE> e://f <code><a href='https://g/'>https://g/</a></code>"
        ),
        "<CODE>a://<wbr>b c://<wbr>d</CODE> e://f <code><a href='https://g/'>https://<wbr>g/</a></code>"
    );
});

test('a stratum port with TLS has a scheme of its own', () => {
    assert.equal(
        stratumUrl('pool.example', 3311),
        'stratum+tcp://pool.example:3311'
    );
    assert.equal(
        stratumUrl('pool.example', '3312', false),
        'stratum+tcp://pool.example:3312'
    );
    assert.equal(
        stratumUrl('pool.example', '3316', true),
        'stratum+tcps://pool.example:3316'
    );
});

test('links, and text outside <code>, stay as they are', () => {
    for (const html of [
        '<a href="https://pool.example/x">https://pool.example/x</a>',
        '<code>quark</code> see <a href="https://pool.example/">here</a>',
        '<code><a href="https://pool.example/">here</a></code>',
        '<a title="Use <code>" href="https://pool.example/x">help</a>',
        "<a title='<code>' href='https://pool.example/x'>https://help</a>",
        "<!-- don't <code> --><a href=https://pool.example/x>help</a>",
        '<img src="https://pool.example/a.png">',
        '<codec>https://pool.example/</codec>',
        '1 < 2, https://pool.example/',
        ''
    ])
        assert.equal(breakAfterScheme(html), html);
});
