<?php
/**
 * The WhatsApp box on the checkout, the cart snapshots, the recovery link and the marks on the order.
 *
 * A cart has a token from the moment its checkout opens. The order always carries that token, so Bodhinox Connect stops
 * the cart's reminder even when a snapshot and the order cross. A snapshot leaves the shop only after the shopper ticked the
 * box in this visit. An order also ends the cart by a message of its own: WooCommerce can disable the order webhooks.
 * Session key bodhinox_cart: { token, phone, hash, posted, ordered }.
 *
 * @package BodhinoxConnect
 */

defined( 'ABSPATH' ) || exit;

/**
 * Checkout side.
 */
class Bodhinox_Connect_Cart {

	const SESSION = 'bodhinox_cart';
	const FIELD   = 'bodhinox/whatsapp-optin';
	const KEEP    = 1209600; // 14 days, in seconds.
	const STOP    = 'bodhinox_connect_stop'; // Action Scheduler hook.
	const CARTS   = 'bodhinox_cart_count'; // Session key: carts sent in this session.

	/**
	 * Registers the shop hooks while a store is connected.
	 */
	public static function init() {
		if ( '' === Bodhinox_Connect_Settings::label() ) {
			return;
		}
		add_action( self::STOP, array( __CLASS__, 'confirm_stop' ), 10, 3 );
		add_action( 'woocommerce_init', array( __CLASS__, 'register_block_field' ) );
		add_action( 'woocommerce_after_checkout_billing_form', array( __CLASS__, 'classic_field' ) );
		add_action( 'wp_enqueue_scripts', array( __CLASS__, 'enqueue' ) );
		add_action( 'wc_ajax_bodhinox_cart', array( __CLASS__, 'snapshot' ) );
		add_action( 'woocommerce_cart_emptied', array( __CLASS__, 'emptied' ) );
		add_action( 'woocommerce_cart_item_removed', array( __CLASS__, 'item_removed' ) );
		add_action( 'wp_loaded', array( __CLASS__, 'recover' ), 30 );
		add_action( 'woocommerce_checkout_create_order', array( __CLASS__, 'stamp_classic' ) );
		add_action( 'woocommerce_checkout_order_processed', array( __CLASS__, 'mark_ordered' ) );
		add_action( 'woocommerce_store_api_checkout_update_order_meta', array( __CLASS__, 'stamp_block' ) );
		add_action( 'woocommerce_store_api_checkout_order_processed', array( __CLASS__, 'block_order_processed' ) );
	}

	/**
	 * The box in the block checkout. WooCommerce keeps a customer's choice and may open it ticked; assets/checkout.js reports
	 * only a tick of this visit.
	 */
	public static function register_block_field() {
		if ( ! function_exists( 'woocommerce_register_additional_checkout_field' ) ) {
			return;
		}
		woocommerce_register_additional_checkout_field(
			array(
				'id'       => self::FIELD,
				'label'    => Bodhinox_Connect_Settings::label(),
				'location' => 'contact',
				'type'     => 'checkbox',
			)
		);
	}

	/**
	 * The box in the classic checkout. Always opens unticked.
	 */
	public static function classic_field() {
		woocommerce_form_field(
			'bodhinox_whatsapp_optin',
			array(
				'type'     => 'checkbox',
				'label'    => esc_html( Bodhinox_Connect_Settings::label() ),
				'required' => false,
				'class'    => array( 'form-row-wide' ),
			),
			''
		);
	}

	/**
	 * The script on the checkout page, and the cart's token.
	 */
	public static function enqueue() {
		if ( ! is_checkout() || is_order_received_page() || is_checkout_pay_page() || ! WC()->session || ! WC()->cart || WC()->cart->is_empty() ) {
			return;
		}
		self::state();
		wp_enqueue_script( 'bodhinox-connect-checkout', plugins_url( 'assets/checkout.js', BODHINOX_CONNECT_FILE ), array(), BODHINOX_CONNECT_VERSION, true );
		wp_localize_script(
			'bodhinox-connect-checkout',
			'bodhinoxConnect',
			array(
				'url'   => WC_AJAX::get_endpoint( 'bodhinox_cart' ),
				'nonce' => wp_create_nonce( 'bodhinox_cart' ),
			)
		);
	}

	/**
	 * This cart's state; a new cart gets a token.
	 *
	 * @return array{token:string,phone:string,hash:string,posted:bool,ordered:bool}
	 */
	private static function state() {
		$state = WC()->session->get( self::SESSION );
		if ( ! is_array( $state ) || empty( $state['token'] ) ) {
			$state = self::new_state();
			WC()->session->set( self::SESSION, $state );
		}
		return $state;
	}

	/**
	 * A fresh state.
	 *
	 * @return array{token:string,phone:string,hash:string,posted:bool,ordered:bool}
	 */
	private static function new_state() {
		return array(
			'token'   => bin2hex( random_bytes( 16 ) ),
			'phone'   => '',
			'hash'    => '',
			'posted'  => false,
			'ordered' => false,
		);
	}

	/**
	 * Tells Bodhinox Connect to stop this cart's reminder, when it knows the cart.
	 *
	 * @param array  $state The cart's state.
	 * @param string $type  Why: 'emptied' (or the consent was withdrawn) or 'ordered'.
	 */
	private static function stop( array $state, $type = 'emptied' ) {
		if ( $state['posted'] && ! $state['ordered'] ) {
			Bodhinox_Connect_Settings::send( self::stop_message( $state['token'], $type ) );
			// That call does not wait for an answer. A stop must not get lost, so it is sent again and checked.
			if ( function_exists( 'as_enqueue_async_action' ) ) {
				as_enqueue_async_action( self::STOP, array( $state['token'], 1, $type ), 'bodhinox-connect' );
			}
		}
		delete_transient( 'bodhinox_cart_' . $state['token'] );
	}

	/**
	 * The message that ends a cart.
	 *
	 * @param string $token The cart's token.
	 * @param string $type  'emptied' or 'ordered'.
	 * @return array{type:string,cart_token:string}
	 */
	private static function stop_message( $token, $type ) {
		return array(
			'type'       => $type,
			'cart_token' => $token,
		);
	}

	/**
	 * Action Scheduler: sends a stop, waits for the answer and tries again later (five times at most).
	 *
	 * @param string $token   The cart's token.
	 * @param int    $attempt Which try this is.
	 * @param string $type    'emptied' or 'ordered'.
	 */
	public static function confirm_stop( $token, $attempt = 1, $type = 'emptied' ) {
		$response = Bodhinox_Connect_Settings::send( self::stop_message( (string) $token, (string) $type ), true );
		if ( null === $response ) {
			return; // Disconnected.
		}
		$status  = is_wp_error( $response ) ? 0 : (int) wp_remote_retrieve_response_code( $response );
		$attempt = (int) $attempt;
		if ( ( 0 === $status || 429 === $status || $status >= 500 ) && $attempt < 5 ) {
			as_schedule_single_action( time() + $attempt * $attempt * MINUTE_IN_SECONDS, self::STOP, array( (string) $token, $attempt + 1, (string) $type ), 'bodhinox-connect' );
		}
	}

	/**
	 * Whether this visitor may send one more snapshot: five carts in a session and 60 snapshots an hour from an address.
	 * The address is the connection's own, because a header can be forged. A shop behind a proxy that hides it can raise
	 * the second limit with the filter bodhinox_connect_snapshots_per_hour.
	 *
	 * @param bool $new_cart Whether the cart was not sent before.
	 * @return bool
	 */
	private static function allowed( $new_cart ) {
		$carts = (int) WC()->session->get( self::CARTS, 0 );
		if ( $new_cart && $carts >= 5 ) {
			return false;
		}
		$address = isset( $_SERVER['REMOTE_ADDR'] ) ? sanitize_text_field( wp_unslash( $_SERVER['REMOTE_ADDR'] ) ) : '';
		$key     = 'bodhinox_cart_ip_' . md5( wp_salt( 'nonce' ) . $address . gmdate( 'YmdH' ) );
		$sent    = (int) get_transient( $key );
		if ( $sent >= (int) apply_filters( 'bodhinox_connect_snapshots_per_hour', 60 ) ) {
			return false;
		}
		set_transient( $key, $sent + 1, HOUR_IN_SECONDS );
		if ( $new_cart ) {
			WC()->session->set( self::CARTS, $carts + 1 );
		}
		return true;
	}

	/**
	 * The shopper's country as the checkout shows it. Never a guess: without it Bodhinox Connect takes only a number in
	 * international form. WooCommerce's own customer country is no help, it starts as the shop's.
	 *
	 * @return string Two letters, or ''.
	 */
	private static function country() {
		$country = strtoupper( self::field( 'country', 2 ) );
		if ( preg_match( '/^[A-Z]{2}$/', $country ) ) {
			return $country;
		}
		$allowed = WC()->countries->get_allowed_countries();
		return 1 === count( $allowed ) ? (string) key( $allowed ) : '';
	}

	/**
	 * A short text field of the request.
	 *
	 * @param string $name Field name.
	 * @param int    $max  Longest value kept.
	 * @return string
	 */
	private static function field( $name, $max ) {
		// phpcs:ignore WordPress.Security.NonceVerification.Missing -- checked in snapshot().
		$value = isset( $_POST[ $name ] ) && is_string( $_POST[ $name ] ) ? sanitize_text_field( wp_unslash( $_POST[ $name ] ) ) : '';
		return self::cut( $value, $max );
	}

	/**
	 * The first characters of a text.
	 *
	 * @param string $value The text.
	 * @param int    $max   Characters kept.
	 * @return string
	 */
	private static function cut( $value, $max ) {
		return function_exists( 'mb_substr' ) ? mb_substr( $value, 0, $max ) : wp_html_excerpt( $value, $max );
	}

	/**
	 * Ajax: the shopper changed the phone or the box. Totals and products come from the server's own cart.
	 */
	public static function snapshot() {
		check_ajax_referer( 'bodhinox_cart', 'nonce' );
		if ( ! WC()->session || ! WC()->cart ) {
			wp_send_json_success();
		}
		$state = self::state();
		if ( $state['ordered'] ) {
			wp_send_json_success();
		}
		if ( '1' !== self::field( 'optin', 1 ) || WC()->cart->is_empty() ) {
			self::stop( $state );
			// A stopped cart stays stopped, so ticking the box again starts a new one.
			WC()->session->set( self::SESSION, self::new_state() );
			wp_send_json_success();
		}
		$phone  = trim( preg_replace( '/[^0-9+().\s-]/', '', self::field( 'phone', 40 ) ) );
		$digits = preg_replace( '/\D/', '', $phone );
		if ( strlen( $digits ) < 7 ) {
			wp_send_json_success();
		}
		$country = self::country();
		// Bodhinox Connect keeps the number of a cart's first snapshot, so a corrected number is a new cart.
		$number = $country . $digits;
		if ( '' !== $state['phone'] && $state['phone'] !== $number ) {
			self::stop( $state );
			$state = self::new_state();
		}

		WC()->cart->calculate_totals();
		$lines      = array();
		$first_item = '';
		foreach ( WC()->cart->get_cart() as $line ) {
			if ( '' === $first_item && isset( $line['data'] ) && is_object( $line['data'] ) ) {
				$first_item = self::cut( trim( html_entity_decode( wp_strip_all_tags( $line['data']->get_name() ), ENT_QUOTES, 'UTF-8' ) ), 100 );
			}
			$lines[] = array(
				'product_id'   => (int) $line['product_id'],
				'variation_id' => (int) $line['variation_id'],
				'quantity'     => $line['quantity'],
				'variation'    => (array) $line['variation'],
			);
		}
		set_transient( 'bodhinox_cart_' . $state['token'], $lines, self::KEEP );

		$cart = array(
			'type'              => 'cart',
			'cart_token'        => $state['token'],
			'phone'             => $phone,
			'country'           => $country,
			'first_name'        => self::field( 'first_name', 50 ),
			'last_name'         => self::field( 'last_name', 50 ),
			'marketing_consent' => true,
			'currency'          => get_woocommerce_currency(),
			'total'             => (string) wc_format_decimal( WC()->cart->get_total( 'edit' ), wc_get_price_decimals() ),
			'item_count'        => (int) WC()->cart->get_cart_contents_count(),
			'first_item'        => $first_item,
			'recovery_url'      => add_query_arg( 'bodhinox_cart', $state['token'], home_url( '/' ) ),
		);
		$hash = md5( (string) wp_json_encode( $cart ) );
		if ( $hash !== $state['hash'] && self::allowed( ! $state['posted'] ) ) {
			Bodhinox_Connect_Settings::send( $cart );
			$state['hash']   = $hash;
			$state['posted'] = true;
		}
		$state['phone'] = $number;
		WC()->session->set( self::SESSION, $state );
		wp_send_json_success();
	}

	/**
	 * The cart was emptied: by the shopper (stop the reminder) or after an order (nothing to send).
	 */
	public static function emptied() {
		$state = WC()->session ? WC()->session->get( self::SESSION ) : null;
		if ( ! is_array( $state ) || empty( $state['token'] ) ) {
			return;
		}
		self::stop( $state );
		WC()->session->set( self::SESSION, null );
	}

	/**
	 * Removing the last product empties the cart too, without WooCommerce's own signal.
	 */
	public static function item_removed() {
		if ( WC()->cart && WC()->cart->is_empty() ) {
			self::emptied();
		}
	}

	/**
	 * The recovery link: puts the products back and opens the checkout. No phone, name or address is filled in.
	 */
	public static function recover() {
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- a link from a message; it only fills this visitor's own cart.
		$token = isset( $_GET['bodhinox_cart'] ) && is_string( $_GET['bodhinox_cart'] ) ? sanitize_text_field( wp_unslash( $_GET['bodhinox_cart'] ) ) : '';
		if ( is_admin() || ! preg_match( '/^[a-f0-9]{32}$/', $token ) || ! WC()->session || ! WC()->cart ) {
			return;
		}
		nocache_headers();
		$lines = get_transient( 'bodhinox_cart_' . $token );
		if ( is_array( $lines ) && WC()->cart->is_empty() ) {
			foreach ( $lines as $line ) {
				try {
					WC()->cart->add_to_cart( $line['product_id'], $line['quantity'], $line['variation_id'], $line['variation'] );
				} catch ( Exception $e ) {
					continue; // No longer sold: the rest of the cart still comes back.
				}
			}
			if ( ! WC()->cart->is_empty() ) {
				// The same token again, so an order from this visit stops the reminders still to come.
				$state           = self::new_state();
				$state['token']  = $token;
				$state['posted'] = true;
				WC()->session->set( self::SESSION, $state );
				WC()->session->set_customer_session_cookie( true );
			}
		}
		wp_safe_redirect( WC()->cart->is_empty() ? wc_get_page_permalink( 'shop' ) : wc_get_checkout_url() );
		exit;
	}

	/**
	 * Puts the token and the box on an order. No leading underscore, so both are in the order webhook.
	 *
	 * @param WC_Order $order The order.
	 * @param bool     $optin Whether the box was ticked.
	 */
	private static function stamp( $order, $optin ) {
		$state = WC()->session ? WC()->session->get( self::SESSION ) : null;
		if ( is_array( $state ) && ! empty( $state['token'] ) ) {
			$order->update_meta_data( 'bodhinox_cart_token', $state['token'] );
		}
		$order->update_meta_data( 'bodhinox_whatsapp_optin', $optin ? 'yes' : 'no' );
	}

	/**
	 * Classic checkout, before WooCommerce saves the order.
	 *
	 * @param WC_Order $order The order.
	 */
	public static function stamp_classic( $order ) {
		// phpcs:ignore WordPress.Security.NonceVerification.Missing -- WooCommerce checked the checkout nonce.
		self::stamp( $order, ! empty( $_POST['bodhinox_whatsapp_optin'] ) );
	}

	/**
	 * Block checkout. Also runs for the draft order, so it must not end the cart.
	 *
	 * @param WC_Order $order The order.
	 */
	public static function stamp_block( $order ) {
		self::stamp( $order, self::block_optin( $order ) );
	}

	/**
	 * Block checkout: the order is placed. The box is saved on it by now.
	 *
	 * @param WC_Order $order The order.
	 */
	public static function block_order_processed( $order ) {
		self::stamp( $order, self::block_optin( $order ) );
		$order->save();
		self::mark_ordered();
	}

	/**
	 * Whether the box was ticked in the block checkout.
	 *
	 * @param WC_Order $order The order.
	 * @return bool
	 */
	private static function block_optin( $order ) {
		try {
			$fields = \Automattic\WooCommerce\Blocks\Package::container()->get( \Automattic\WooCommerce\Blocks\Domain\Services\CheckoutFields::class );
			return (bool) $fields->get_field_from_object( self::FIELD, $order, 'other' );
		} catch ( Throwable $e ) {
			return (bool) $order->get_meta( '_wc_other/' . self::FIELD );
		}
	}

	/**
	 * This cart is an order now: its reminders end, and no more snapshots, also when the payment has to be tried again.
	 */
	public static function mark_ordered() {
		$state = WC()->session ? WC()->session->get( self::SESSION ) : null;
		if ( is_array( $state ) && ! empty( $state['token'] ) ) {
			self::stop( $state, 'ordered' );
			$state['ordered'] = true;
			WC()->session->set( self::SESSION, $state );
		}
	}
}
