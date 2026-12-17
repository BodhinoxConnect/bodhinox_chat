<?php
/**
 * The buyer's WhatsApp answer to "do you confirm this cash on delivery order?", written to the order.
 *
 * Bodhinox Connect posts { order_id, answer, set_status } to bodhinox/v1/cod-answer, signed with the store's secret. The
 * answer becomes an order note and, when the buyer cancelled and the workspace chose a status, that status. The same
 * answer twice changes nothing. Nothing is read back: the reply only says whether it was saved.
 *
 * @package BodhinoxConnect
 */

defined( 'ABSPATH' ) || exit;

/**
 * The signed route.
 */
class Bodhinox_Connect_Cod {

	const META    = '_bodhinox_cod_answer';
	const MAX_AGE = 3600; // Seconds between our clock and the sender's.

	/**
	 * Registers the route.
	 */
	public static function init() {
		add_action( 'rest_api_init', array( __CLASS__, 'register' ) );
	}

	/**
	 * POST bodhinox/v1/cod-answer.
	 */
	public static function register() {
		register_rest_route(
			'bodhinox/v1',
			'/cod-answer',
			array(
				'methods'             => 'POST',
				'callback'            => array( __CLASS__, 'answer' ),
				'permission_callback' => array( __CLASS__, 'allowed' ),
			)
		);
	}

	/**
	 * Only a fresh message signed with this store's secret passes. No order is loaded before this.
	 *
	 * @param WP_REST_Request $request The request.
	 * @return true|WP_Error
	 */
	public static function allowed( $request ) {
		$body     = (string) $request->get_body();
		$given    = (string) $request->get_header( 'x_bodhinox_signature' );
		$expected = Bodhinox_Connect_Settings::sign( "bodhinox-cod-v1\n", $body );
		$data     = json_decode( $body, true );
		if ( '' === $expected || ! hash_equals( $expected, $given )
			|| ! is_array( $data ) || ! isset( $data['sent_at'] ) || ! is_int( $data['sent_at'] )
			|| abs( time() - $data['sent_at'] ) > self::MAX_AGE ) {
			return new WP_Error( 'bodhinox_unauthorized', 'Not authorized', array( 'status' => 401 ) );
		}
		return true;
	}

	/**
	 * Saves the answer on the order.
	 *
	 * @param WP_REST_Request $request The request, already checked by allowed().
	 * @return WP_REST_Response|WP_Error
	 */
	public static function answer( $request ) {
		$data       = json_decode( (string) $request->get_body(), true );
		$order_id   = isset( $data['order_id'] ) ? $data['order_id'] : null;
		$answer     = isset( $data['answer'] ) ? $data['answer'] : null;
		$set_status = isset( $data['set_status'] ) ? $data['set_status'] : null;
		if ( ! is_string( $order_id ) || ! preg_match( '/^\d{1,20}$/D', $order_id )
			|| ! in_array( $answer, array( 'confirmed', 'declined' ), true )
			|| ! in_array( $set_status, array( null, 'on-hold', 'cancelled' ), true ) ) {
			return new WP_Error( 'bodhinox_invalid', 'Invalid message', array( 'status' => 400 ) );
		}
		$order = wc_get_order( (int) $order_id );
		if ( ! $order instanceof WC_Order || 'cod' !== $order->get_payment_method() ) {
			return new WP_Error( 'bodhinox_order_not_found', 'Order not found', array( 'status' => 404 ) );
		}
		if ( $answer === $order->get_meta( self::META ) ) {
			return self::saved( 'already', false );
		}

		$note = 'confirmed' === $answer
			? __( 'The customer confirmed this cash on delivery order on WhatsApp.', 'bodhinox-connect' )
			: __( 'The customer cancelled this cash on delivery order on WhatsApp.', 'bodhinox-connect' );
		$order->update_meta_data( self::META, $answer );
		// A shipped or completed order keeps its status. update_status() adds no note when the status stays the same.
		if ( 'declined' === $answer && null !== $set_status && $set_status !== $order->get_status()
			&& $order->has_status( array( 'pending', 'on-hold', 'processing' ) ) ) {
			// Saves the answer and the status together.
			if ( ! $order->update_status( $set_status, $note ) ) {
				return new WP_Error( 'bodhinox_not_saved', 'The order could not be saved', array( 'status' => 500 ) );
			}
			return self::saved( 'saved', true );
		}
		$order->add_order_note( $note );
		$order->save();
		return self::saved( 'saved', false );
	}

	/**
	 * The success reply.
	 *
	 * @param string $result         'saved' or 'already'.
	 * @param bool   $status_changed Whether the order's status changed.
	 * @return WP_REST_Response
	 */
	private static function saved( $result, $status_changed ) {
		return new WP_REST_Response(
			array(
				'ok'             => true,
				'result'         => $result,
				'status_changed' => $status_changed,
			),
			200
		);
	}
}
