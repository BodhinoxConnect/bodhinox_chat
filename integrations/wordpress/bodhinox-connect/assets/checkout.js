/* Bodhinox Connect: tells the shop's own server when the phone or the WhatsApp box changes at the checkout. */
( function () {
	'use strict';
	var config = window.bodhinoxConnect;
	if ( ! config || ! window.fetch || ! window.FormData ) {
		return;
	}
	var timer = null;
	var ticked = false;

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

	function post() {
		timer = null;
		var input = box();
		var on = !! ( input && input.checked );
		// An unticked box is reported only when it was ticked before.
		if ( ! on && ! ticked ) {
			return;
		}
		if ( on && ! read( 'phone' ) ) {
			return;
		}
		ticked = on;
		var data = new FormData();
		data.append( 'nonce', config.nonce );
		data.append( 'optin', on ? '1' : '0' );
		if ( on ) {
			[ 'phone', 'country', 'first_name', 'last_name' ].forEach( function ( name ) {
				data.append( name, read( name ) );
			} );
		}
		window.fetch( config.url, { method: 'POST', body: data, credentials: 'same-origin', keepalive: true } ).catch( function () {} );
	}

	function plan() {
		window.clearTimeout( timer );
		timer = window.setTimeout( post, 1200 );
	}

	// "change", not "input": a number is sent once it is finished, never half typed.
	document.addEventListener( 'change', function ( event ) {
		var id = ( event.target && event.target.id ) || '';
		if ( /bodhinox[-_]whatsapp[-_]optin$/.test( id ) || /^(billing|shipping)[-_](phone|country|first_name|last_name)$/.test( id ) ) {
			plan();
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
	// The box may already be ticked from the shopper's account when the checkout opens.
	window.setTimeout( plan, 2000 );
}() );
