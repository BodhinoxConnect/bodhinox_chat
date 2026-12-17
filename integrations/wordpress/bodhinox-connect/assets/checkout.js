/* Bodhinox Connect: tells the shop's own server when the phone or the WhatsApp box changes at the checkout. */
( function () {
	'use strict';
	var config = window.bodhinoxConnect;
	if ( ! config || ! window.fetch || ! window.FormData ) {
		return;
	}
	var timer = null;
	// Ticked by the shopper on this page. WooCommerce's block checkout may open with a returning customer's saved choice
	// already ticked: that is no consent given now, so it is not reported.
	var chosen = false;
	var running = 0;
	var withdrawn = false;

	function box() {
		return document.querySelector( 'input[type="checkbox"]#bodhinox_whatsapp_optin, input[type="checkbox"][id$="bodhinox-whatsapp-optin"]' );
	}

	// Classic ids use "billing_phone", the blocks "billing-phone" and "shipping-phone".
	function read( name ) {
		var ids = [ 'billing_' + name, 'billing-' + name, 'shipping-' + name ];
		for ( var i = 0; i < ids.length; i++ ) {
			var input = document.getElementById( ids[ i ] );
			if ( input && typeof input.value === 'string' && input.value.trim() ) {
				return input.value.trim();
			}
		}
		return '';
	}

	function send( fields, done ) {
		var data = new FormData();
		data.append( 'nonce', config.nonce );
		Object.keys( fields ).forEach( function ( name ) {
			data.append( name, fields[ name ] );
		} );
		window.fetch( config.url, { method: 'POST', body: data, credentials: 'same-origin', keepalive: true } ).then( done, done );
	}

	function post() {
		window.clearTimeout( timer );
		timer = null;
		var input = box();
		if ( ! chosen || ! input || ! input.checked || ! read( 'phone' ) ) {
			return;
		}
		running++;
		send(
			{ optin: '1', phone: read( 'phone' ), country: read( 'country' ), first_name: read( 'first_name' ), last_name: read( 'last_name' ) },
			function () {
				running--;
				if ( withdrawn ) {
					withdraw();
				}
			}
		);
	}

	// At once, except behind a report still on its way: two requests at the same time overwrite each other's session.
	function withdraw() {
		withdrawn = running > 0;
		if ( ! withdrawn ) {
			send( { optin: '0' }, function () {} );
		}
	}

	function plan() {
		window.clearTimeout( timer );
		timer = window.setTimeout( post, 1200 );
	}

	// "change", not "input": a number is sent once it is finished, never half typed.
	document.addEventListener( 'change', function ( event ) {
		var id = ( event.target && event.target.id ) || '';
		if ( /bodhinox[-_]whatsapp[-_]optin$/.test( id ) ) {
			chosen = !! event.target.checked;
			if ( chosen ) {
				withdrawn = false;
				plan();
			} else {
				window.clearTimeout( timer );
				timer = null;
				withdraw();
			}
		} else if ( /^(billing|shipping)[-_](phone|country|first_name|last_name)$/.test( id ) ) {
			plan();
		}
	} );
	// The shopper leaves: what is still waiting goes now.
	window.addEventListener( 'pagehide', function () {
		if ( withdrawn ) {
			withdrawn = false;
			send( { optin: '0' }, function () {} );
		} else if ( timer ) {
			post();
		}
	} );
	// The classic country list (selectWoo) reports a choice through jQuery only. plan() waits, so hearing it twice is harmless.
	function listen() {
		if ( window.jQuery ) {
			window.jQuery( document.body ).on( 'change', '#billing_country, #shipping_country', plan );
		}
	}
	if ( 'loading' === document.readyState ) {
		document.addEventListener( 'DOMContentLoaded', listen );
	} else {
		listen();
	}
}() );
